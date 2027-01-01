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
  computeMediaImpactPct,
  enumerateValidExternalMediaQuotes,
  externalMediaOperationId,
  externalMediaUploadId,
  getExternalImageModel,
  getExternalVideoModel,
  listExternalImageModels,
  listExternalVideoModels,
  mediaQuoteImpactKey,
  quoteExternalMedia,
  verifyExternalMediaQuoteBinding,
} from './external-media.js';

test('external media catalog v1 metadata, allowlisted models, and provider routing match Option A (2027-01-01.v1)', () => {
  assert.equal(EXTERNAL_MEDIA_CATALOG_VERSION, '2027-01-01.v1');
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
    ['google/veo-3.1-lite', 'black-forest-labs/flux-3-1-video', 'bytedance/seedance-2.6-flash'],
  );
  assert.equal(EXTERNAL_MEDIA_CATALOG.defaultVideoModel, 'google/veo-3.1-lite');

  const veo = getExternalVideoModel('google/veo-3.1-lite')!;
  assert.deepEqual(veo.providerOnly, ['google-vertex']);
  assert.equal(veo.recipientLabel, 'Google (Google Vertex)');
  assert.equal(veo.label, 'Veo 3.1 Lite');
  assert.equal(veo.badge, 'Fast · Default');
  assert.equal(veo.audioToggleSupported, true);
  assert.equal(veo.defaultGenerateAudio, true);
  assert.equal(veo.pricingIsEstimate, false);
  assert.equal(veo.pinnedQuality, undefined);
  assert.deepEqual(veo.aspectRatios, ['16:9', '9:16']);
  assert.deepEqual(veo.durationsSeconds, [4, 6, 8]);
  assert.equal(veo.defaultDurationSeconds, 6);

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

test('quoteExternalMedia matches live-verified benchmark estimates and hard ceilings', () => {
  const imgQuote = quoteExternalMedia({
    kind: 'image',
    model: 'google/gemini-nano-banana-3',
    aspectRatio: '16:9',
  });
  assert.equal(imgQuote.catalogVersion, '2027-01-01.v1');
  assert.equal(imgQuote.estimatedMicroUsd, 50_000);
  assert.equal(imgQuote.ceilingMicroUsd, 150_000);
  assert.equal(imgQuote.allowFallbacks, false);
  assert.equal(imgQuote.responseFormat, 'b64_json');
  assert.equal(imgQuote.n, 1);
  assert.equal(imgQuote.dataCollection, 'deny');
  assert.deepEqual(imgQuote.providerOnly, ['google-vertex', 'google-ai-studio']);

  const veo6s = quoteExternalMedia({
    kind: 'video',
    model: 'google/veo-3.1-lite',
    aspectRatio: '16:9',
    durationSeconds: 6,
    resolution: '720p',
  });
  assert.equal(veo6s.estimatedMicroUsd, 300_000);
  assert.equal(veo6s.ceilingMicroUsd, 400_000);
  assert.equal(veo6s.generateAudio, true);
  assert.deepEqual(veo6s.providerOnly, ['google-vertex']);

  const veo6sMute = quoteExternalMedia({
    kind: 'video',
    model: 'google/veo-3.1-lite',
    aspectRatio: '16:9',
    durationSeconds: 6,
    resolution: '720p',
    generateAudio: false,
  });
  assert.equal(veo6sMute.estimatedMicroUsd, 180_000);
  assert.equal(veo6sMute.ceilingMicroUsd, 250_000);
  assert.equal(veo6sMute.generateAudio, false);
  assert.ok(veo6sMute.ceilingMicroUsd < veo6s.ceilingMicroUsd);

  const veo8s1080 = quoteExternalMedia({
    kind: 'video',
    model: 'google/veo-3.1-lite',
    aspectRatio: '9:16',
    durationSeconds: 8,
    resolution: '1080p',
    generateAudio: true,
  });
  assert.equal(veo8s1080.estimatedMicroUsd, 640_000);
  assert.equal(veo8s1080.ceilingMicroUsd, 800_000);

  const veo8s1080Mute = quoteExternalMedia({
    kind: 'video',
    model: 'google/veo-3.1-lite',
    aspectRatio: '9:16',
    durationSeconds: 8,
    resolution: '1080p',
    generateAudio: false,
  });
  assert.equal(veo8s1080Mute.estimatedMicroUsd, 400_000);
  assert.equal(veo8s1080Mute.ceilingMicroUsd, 500_000);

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

  const seedance4s = quoteExternalMedia({
    kind: 'video',
    model: 'bytedance/seedance-2.6-flash',
    aspectRatio: '16:9',
    durationSeconds: 4,
    resolution: '720p',
    generateAudio: true,
  });
  assert.equal(seedance4s.estimatedMicroUsd, 410_000);
  assert.equal(seedance4s.ceilingMicroUsd, 700_000);

  const seedance5s = quoteExternalMedia({
    kind: 'video',
    model: 'bytedance/seedance-2.6-flash',
    aspectRatio: '4:3',
    durationSeconds: 5,
    resolution: '720p',
    generateAudio: true,
  });
  assert.equal(seedance5s.estimatedMicroUsd, 510_000);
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
  assert.equal(seedance5sMute.estimatedMicroUsd, 510_000);
  assert.equal(seedance5sMute.ceilingMicroUsd, 850_000);

  const seedance8s1080 = quoteExternalMedia({
    kind: 'video',
    model: 'bytedance/seedance-2.6-flash',
    aspectRatio: '16:9',
    durationSeconds: 8,
    resolution: '1080p',
    generateAudio: true,
  });
  assert.equal(seedance8s1080.estimatedMicroUsd, 1_640_000);
  assert.equal(seedance8s1080.ceilingMicroUsd, 2_300_000);
});

test('quoteExternalMedia fails closed on unallowlisted models, invalid options, or disabled audio on always-on models', () => {
  assert.throws(
    () => quoteExternalMedia({ kind: 'image', model: 'openai/gpt-image-1', aspectRatio: '1:1' }),
    (err: unknown) => err instanceof ExternalMediaCatalogError && err.code === 'UNSUPPORTED_MEDIA_MODEL',
  );
  assert.throws(
    () =>
      quoteExternalMedia({
        kind: 'video',
        model: 'google/gemini-omni-1.2-flash',
        aspectRatio: '16:9',
        durationSeconds: 5,
        resolution: '720p',
      }),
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
        model: 'google/veo-3.1-lite',
        aspectRatio: '1:1', // not supported by Veo 3.1 Lite
        durationSeconds: 6,
        resolution: '720p',
      }),
    (err: unknown) => err instanceof ExternalMediaCatalogError && err.code === 'INVALID_MEDIA_OPTION',
  );
  assert.throws(
    () =>
      quoteExternalMedia({
        kind: 'video',
        model: 'google/veo-3.1-lite',
        aspectRatio: '16:9',
        durationSeconds: 5, // Veo 3.1 Lite supports [4, 6, 8] only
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

  // Switching from Seedance (1:1, 5s, audio: false) to Veo 3.1 Lite clamps aspectRatio -> 16:9 and 5s -> 4s while preserving generateAudio: false.
  assert.deepEqual(
    clampExternalMediaSelection({
      kind: 'video',
      model: 'google/veo-3.1-lite',
      aspectRatio: '1:1',
      durationSeconds: 5,
      resolution: '1080p',
      generateAudio: false,
    }),
    {
      kind: 'video',
      model: 'google/veo-3.1-lite',
      aspectRatio: '16:9',
      durationSeconds: 4,
      resolution: '1080p',
      generateAudio: false,
    },
  );

  // Switching 4s and muted to FLUX clamps durationSeconds -> 5s (nearest valid), forces audio -> true, and keeps 1:1.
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
  // 7 image + 24 Veo 3.1 Lite + 30 FLUX + 80 Seedance = 141 valid tuples.
  assert.equal(quotes.length, 141);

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

test('mediaQuoteImpactKey and computeMediaImpactPct match weekly allowance rules with Math.ceil maxPct', () => {
  assert.equal(mediaQuoteImpactKey('image', 'google/gemini-nano-banana-3', '1K'), 'image:google/gemini-nano-banana-3');
  assert.equal(mediaQuoteImpactKey('image', 'google/gemini-nano-banana-3'), 'image:google/gemini-nano-banana-3');
  assert.equal(
    mediaQuoteImpactKey('video', 'google/veo-3.1-lite', '720p', 6, true),
    'video:google/veo-3.1-lite:720p:6:audio',
  );
  assert.equal(
    mediaQuoteImpactKey('video', 'google/veo-3.1-lite', '720p', 6, false),
    'video:google/veo-3.1-lite:720p:6:mute',
  );
  assert.equal(
    mediaQuoteImpactKey('video', 'black-forest-labs/flux-3-1-video', '720p', 5, false),
    'video:black-forest-labs/flux-3-1-video:720p:5:audio',
  );

  // Default Veo 6s: $0.30 est / $0.40 ceil against $7.50 weekly limit -> 4% est, 5.33% ceil -> { estPct: 4, maxPct: 6 }
  assert.deepEqual(computeMediaImpactPct(300_000, 400_000, 7_500_000), { estPct: 4, maxPct: 6 });
  // Default Nano Banana 3: $0.05 est / $0.15 ceil against $3.75 weekly limit -> 1.33% est -> 1%, 4.0% ceil -> 4%
  assert.deepEqual(computeMediaImpactPct(50_000, 150_000, 3_750_000), { estPct: 1, maxPct: 4 });
  // Exact integer ceiling without float overshoot
  assert.deepEqual(computeMediaImpactPct(14, 14, 100), { estPct: 14, maxPct: 14 });
  // Zero weekly limit fails closed to 100%
  assert.deepEqual(computeMediaImpactPct(50_000, 150_000, 0), { estPct: 100, maxPct: 100 });
});
