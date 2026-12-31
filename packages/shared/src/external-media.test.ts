import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  CATALOG_CANONICAL_SHA256,
  EXTERNAL_MEDIA_CATALOG,
  EXTERNAL_MEDIA_CATALOG_VERSION,
  EXTERNAL_MEDIA_DATA_COLLECTION,
  MAX_MEDIA_REQUEST_SPEND_MICRO_USD,
  ExternalMediaCatalogError,
  canonicalCatalogPayload,
  canonicalMediaQuoteDigest,
  canonicalMediaQuotePayload,
  clampExternalMediaSelection,
  computeCatalogCanonicalSha256,
  enumerateValidExternalMediaQuotes,
  externalMediaOperationId,
  externalMediaUploadId,
  getExternalImageModel,
  getExternalVideoModel,
  listExternalImageModels,
  listExternalVideoModels,
  quoteExternalMedia,
  verifyExternalMediaQuoteBinding,
} from './external-media.js';

test('external media catalog v1 metadata, allowlisted models, and provider routing match Rev 8', () => {
  assert.equal(EXTERNAL_MEDIA_CATALOG_VERSION, '2026-12-31.v1');
  assert.equal(EXTERNAL_MEDIA_DATA_COLLECTION, 'deny');
  assert.equal(MAX_MEDIA_REQUEST_SPEND_MICRO_USD, 2_500_000);

  const images = listExternalImageModels();
  assert.deepEqual(
    images.map(m => m.id),
    ['google/gemini-nano-banana-3'],
  );
  const img = getExternalImageModel('google/gemini-nano-banana-3')!;
  assert.deepEqual(img.providerOnly, ['google-vertex', 'google-ai-studio']);
  assert.equal(img.recipientLabel, 'Google (Google Vertex / Google AI Studio)');
  assert.equal(img.dataCollection, 'deny');
  assert.equal(img.allowFallbacks, false);
  assert.equal(img.responseFormat, 'b64_json');
  assert.equal(img.n, 1);
  assert.equal(img.resolution, '1K');
  assert.deepEqual(img.aspectRatios, ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3']);

  const videos = listExternalVideoModels();
  assert.deepEqual(
    videos.map(m => m.id),
    ['google/gemini-omni-1.2-flash', 'black-forest-labs/flux-3-1-video', 'bytedance/seedance-2.6-flash'],
  );

  const gemini = getExternalVideoModel('google/gemini-omni-1.2-flash')!;
  assert.deepEqual(gemini.providerOnly, ['google-ai-studio']);
  assert.equal(gemini.recipientLabel, 'Google (Google AI Studio)');
  assert.equal(gemini.audioToggleSupported, false);
  assert.equal(gemini.pinnedQuality, undefined);
  assert.deepEqual(gemini.aspectRatios, ['16:9', '9:16']);
  assert.deepEqual(gemini.durationsSeconds, [4, 5, 6, 8]);

  const flux = getExternalVideoModel('black-forest-labs/flux-3-1-video')!;
  assert.deepEqual(flux.providerOnly, ['black-forest-labs']);
  assert.equal(flux.recipientLabel, 'Black Forest Labs');
  assert.equal(flux.audioToggleSupported, false);
  assert.equal(flux.pinnedQuality, 'low');
  assert.deepEqual(flux.aspectRatios, ['16:9', '9:16', '1:1', '4:3', '3:4']);
  assert.deepEqual(flux.durationsSeconds, [5, 6, 8]);

  const seedance = getExternalVideoModel('bytedance/seedance-2.6-flash')!;
  assert.deepEqual(seedance.providerOnly, ['seed']);
  assert.equal(seedance.recipientLabel, 'ByteDance (Seed)');
  assert.equal(seedance.audioToggleSupported, true);
  assert.equal(seedance.defaultGenerateAudio, true);
  assert.equal(seedance.pricingIsEstimate, true);
  assert.deepEqual(seedance.aspectRatios, ['16:9', '9:16', '1:1', '4:3', '3:4']);
  assert.deepEqual(seedance.durationsSeconds, [4, 5, 6, 8]);
});

test('quoteExternalMedia matches Rev 8 benchmark estimates and hard ceilings', () => {
  const imgQuote = quoteExternalMedia({
    kind: 'image',
    model: 'google/gemini-nano-banana-3',
    aspectRatio: '16:9',
  });
  assert.equal(imgQuote.catalogVersion, '2026-12-31.v1');
  assert.equal(imgQuote.estimatedMicroUsd, 50_000);
  assert.equal(imgQuote.ceilingMicroUsd, 150_000);
  assert.equal(imgQuote.allowFallbacks, false);
  assert.equal(imgQuote.responseFormat, 'b64_json');
  assert.equal(imgQuote.n, 1);
  assert.equal(imgQuote.dataCollection, 'deny');
  assert.deepEqual(imgQuote.providerOnly, ['google-vertex', 'google-ai-studio']);

  const gemini5s = quoteExternalMedia({
    kind: 'video',
    model: 'google/gemini-omni-1.2-flash',
    aspectRatio: '16:9',
    durationSeconds: 5,
    resolution: '720p',
  });
  assert.equal(gemini5s.estimatedMicroUsd, 350_000);
  assert.equal(gemini5s.ceilingMicroUsd, 450_000);
  assert.equal(gemini5s.generateAudio, true);

  const gemini8s1080 = quoteExternalMedia({
    kind: 'video',
    model: 'google/gemini-omni-1.2-flash',
    aspectRatio: '9:16',
    durationSeconds: 8,
    resolution: '1080p',
    generateAudio: true,
  });
  assert.equal(gemini8s1080.ceilingMicroUsd, 1_000_000);

  const flux5s = quoteExternalMedia({
    kind: 'video',
    model: 'black-forest-labs/flux-3-1-video',
    aspectRatio: '1:1',
    durationSeconds: 5,
    resolution: '720p',
  });
  assert.equal(flux5s.estimatedMicroUsd, 500_000);
  assert.equal(flux5s.ceilingMicroUsd, 650_000);
  assert.equal(flux5s.pinnedQuality, 'low');

  const flux8s1080 = quoteExternalMedia({
    kind: 'video',
    model: 'black-forest-labs/flux-3-1-video',
    aspectRatio: '16:9',
    durationSeconds: 8,
    resolution: '1080p',
  });
  assert.equal(flux8s1080.ceilingMicroUsd, 1_850_000);

  const seedance5s = quoteExternalMedia({
    kind: 'video',
    model: 'bytedance/seedance-2.6-flash',
    aspectRatio: '4:3',
    durationSeconds: 5,
    resolution: '720p',
    generateAudio: true,
  });
  assert.equal(seedance5s.estimatedMicroUsd, 350_000);
  assert.equal(seedance5s.ceilingMicroUsd, 850_000);
  assert.equal(seedance5s.pricingIsEstimate, true);

  const seedance5sMute = quoteExternalMedia({
    kind: 'video',
    model: 'bytedance/seedance-2.6-flash',
    aspectRatio: '4:3',
    durationSeconds: 5,
    resolution: '720p',
    generateAudio: false,
  });
  assert.equal(seedance5sMute.generateAudio, false);
  assert.ok(seedance5sMute.ceilingMicroUsd < seedance5s.ceilingMicroUsd);

  const seedance8s1080 = quoteExternalMedia({
    kind: 'video',
    model: 'bytedance/seedance-2.6-flash',
    aspectRatio: '16:9',
    durationSeconds: 8,
    resolution: '1080p',
    generateAudio: true,
  });
  assert.equal(seedance8s1080.ceilingMicroUsd, 1_800_000);
});

test('quoteExternalMedia fails closed on unallowlisted models, invalid options, or disabled audio on always-on models', () => {
  assert.throws(
    () => quoteExternalMedia({ kind: 'image', model: 'openai/gpt-image-1', aspectRatio: '1:1' }),
    (err: unknown) => err instanceof ExternalMediaCatalogError && err.code === 'UNSUPPORTED_MEDIA_MODEL',
  );
  assert.throws(
    () => quoteExternalMedia({ kind: 'image', model: 'google/gemini-nano-banana-3', aspectRatio: '21:9' }),
    (err: unknown) => err instanceof ExternalMediaCatalogError && err.code === 'INVALID_MEDIA_OPTION',
  );
  assert.throws(
    () =>
      quoteExternalMedia({
        kind: 'image',
        model: 'google/gemini-nano-banana-3',
        aspectRatio: '1:1',
        resolution: '4K',
      }),
    (err: unknown) => err instanceof ExternalMediaCatalogError && err.code === 'INVALID_MEDIA_OPTION',
  );
  assert.throws(
    () =>
      quoteExternalMedia({
        kind: 'image',
        model: 'google/gemini-nano-banana-3',
        aspectRatio: '1:1',
        durationSeconds: 5,
      } as unknown as Parameters<typeof quoteExternalMedia>[0]),
    (err: unknown) => err instanceof ExternalMediaCatalogError && err.code === 'INVALID_MEDIA_OPTION',
  );
  assert.throws(
    () =>
      quoteExternalMedia({
        kind: 'video',
        model: 'google/gemini-omni-1.2-flash',
        aspectRatio: '1:1', // not supported by Gemini Omni
        durationSeconds: 5,
        resolution: '720p',
      }),
    (err: unknown) => err instanceof ExternalMediaCatalogError && err.code === 'INVALID_MEDIA_OPTION',
  );
  assert.throws(
    () =>
      quoteExternalMedia({
        kind: 'video',
        model: 'black-forest-labs/flux-3-1-video',
        aspectRatio: '16:9',
        durationSeconds: 4, // FLUX starts at 5s
        resolution: '720p',
      }),
    (err: unknown) => err instanceof ExternalMediaCatalogError && err.code === 'INVALID_MEDIA_OPTION',
  );
  assert.throws(
    () =>
      quoteExternalMedia({
        kind: 'video',
        model: 'google/gemini-omni-1.2-flash',
        aspectRatio: '16:9',
        durationSeconds: 5,
        resolution: '720p',
        generateAudio: false, // always-on audio cannot be disabled
      }),
    (err: unknown) => err instanceof ExternalMediaCatalogError && err.code === 'INVALID_MEDIA_OPTION',
  );
  assert.throws(
    () =>
      quoteExternalMedia({
        kind: 'video',
        model: 'black-forest-labs/flux-3-1-video',
        aspectRatio: '16:9',
        durationSeconds: 5,
        resolution: '720p',
        generateAudio: false,
      }),
    (err: unknown) => err instanceof ExternalMediaCatalogError && err.code === 'INVALID_MEDIA_OPTION',
  );
});

test('clampExternalMediaSelection clamps unsupported models/options cleanly across model switches', () => {
  // Unknown image model & aspect ratio clamp to curated default.
  assert.deepEqual(clampExternalMediaSelection({ kind: 'image', model: 'bad/model', aspectRatio: '99:1' }), {
    kind: 'image',
    model: 'google/gemini-nano-banana-3',
    aspectRatio: '1:1',
    resolution: '1K',
  });

  // Switching from Seedance (1:1, 4s, audio: false) to Gemini Omni clamps aspectRatio -> 16:9 and audio -> true.
  assert.deepEqual(
    clampExternalMediaSelection({
      kind: 'video',
      model: 'google/gemini-omni-1.2-flash',
      aspectRatio: '1:1',
      durationSeconds: 4,
      resolution: '1080p',
      generateAudio: false,
    }),
    {
      kind: 'video',
      model: 'google/gemini-omni-1.2-flash',
      aspectRatio: '16:9',
      durationSeconds: 4,
      resolution: '1080p',
      generateAudio: true,
    },
  );

  // Switching 4s to FLUX clamps durationSeconds -> 5s (nearest valid) and keeps 1:1.
  assert.deepEqual(
    clampExternalMediaSelection({
      kind: 'video',
      model: 'black-forest-labs/flux-3-1-video',
      aspectRatio: '1:1',
      durationSeconds: 4,
      resolution: '720p',
      generateAudio: false,
    }),
    {
      kind: 'video',
      model: 'black-forest-labs/flux-3-1-video',
      aspectRatio: '1:1',
      durationSeconds: 5,
      resolution: '720p',
      generateAudio: true,
    },
  );

  // Seedance preserves generateAudio: false and 4s.
  assert.deepEqual(
    clampExternalMediaSelection({
      kind: 'video',
      model: 'bytedance/seedance-2.6-flash',
      aspectRatio: '3:4',
      durationSeconds: 4,
      resolution: '1080p',
      generateAudio: false,
    }),
    {
      kind: 'video',
      model: 'bytedance/seedance-2.6-flash',
      aspectRatio: '3:4',
      durationSeconds: 4,
      resolution: '1080p',
      generateAudio: false,
    },
  );
});

test('CATALOG_CANONICAL_SHA256 covers every valid option tuple deterministically and matches Node SHA-256', async () => {
  const quotes = enumerateValidExternalMediaQuotes();
  // 7 image + 16 Gemini Omni + 30 FLUX + 80 Seedance = 133 valid tuples.
  assert.equal(quotes.length, 133);

  const seenDigests = new Set<string>();
  for (const quote of quotes) {
    assert.equal(quote.catalogVersion, EXTERNAL_MEDIA_CATALOG.catalogVersion);
    assert.equal(quote.dataCollection, 'deny');
    assert.ok(quote.providerOnly.length > 0);
    assert.ok(quote.estimatedMicroUsd > 0);
    assert.ok(quote.estimatedMicroUsd <= quote.ceilingMicroUsd);
    assert.ok(quote.ceilingMicroUsd <= MAX_MEDIA_REQUEST_SPEND_MICRO_USD);

    // Every enumerated quote must have a unique deterministic canonical digest.
    const digest = await canonicalMediaQuoteDigest(quote);
    assert.match(digest, /^[a-f0-9]{64}$/);
    assert.equal(digest, createHash('sha256').update(canonicalMediaQuotePayload(quote)).digest('hex'));
    assert.equal(seenDigests.has(digest), false, `duplicate quote digest for ${quote.model}`);
    seenDigests.add(digest);

    // Re-quoting via verifyExternalMediaQuoteBinding succeeds on exact binding and rejects mismatches.
    assert.deepEqual(
      verifyExternalMediaQuoteBinding(quote, {
        catalogVersion: quote.catalogVersion,
        ceilingMicroUsd: quote.ceilingMicroUsd,
        providerOnly: [...quote.providerOnly],
        dataCollection: quote.dataCollection,
      }),
      { ok: true },
    );
    assert.equal(
      verifyExternalMediaQuoteBinding(quote, {
        catalogVersion: quote.catalogVersion,
        ceilingMicroUsd: quote.ceilingMicroUsd + 1,
        providerOnly: [...quote.providerOnly],
        dataCollection: quote.dataCollection,
      }).ok,
      false,
    );
    assert.equal(
      verifyExternalMediaQuoteBinding(quote, {
        catalogVersion: quote.catalogVersion,
        ceilingMicroUsd: quote.ceilingMicroUsd,
        providerOnly: [...quote.providerOnly, 'untrusted-provider'],
        dataCollection: quote.dataCollection,
      }).ok,
      false,
    );
    assert.equal(
      verifyExternalMediaQuoteBinding(quote, {
        catalogVersion: quote.catalogVersion,
        ceilingMicroUsd: quote.ceilingMicroUsd,
        providerOnly: [...quote.providerOnly],
        dataCollection: 'allow',
      }).ok,
      false,
    );
  }

  const computed = await computeCatalogCanonicalSha256();
  const nodeComputed = createHash('sha256').update(canonicalCatalogPayload(), 'utf8').digest('hex');
  assert.equal(computed, nodeComputed);
  assert.equal(computed, CATALOG_CANONICAL_SHA256);
});

test('externalMediaUploadId matches writeAttachment default bg-<sha256(opId).slice(0,32)> derivation', async () => {
  const purchaseId = 'mp_0123456789abcdef0123456789abcdef';
  const opId = externalMediaOperationId(purchaseId);
  assert.equal(opId, `generated-media:${purchaseId}`);
  const expected = `bg-${createHash('sha256').update(opId).digest('hex').slice(0, 32)}`;
  assert.equal(await externalMediaUploadId(purchaseId), expected);
});
