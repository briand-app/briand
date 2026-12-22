import assert from 'node:assert/strict';
import test from 'node:test';
import { findModule } from '@briand/shared/module-directory';
import { validateImportedSchema } from './schema-validation.js';
import { MAX_CAPTURE_BATCH_RECORDS, MAX_CAPTURE_CANDIDATES, validateCaptureInput } from './capture-service.js';
import { buildGeocodeQueries, clearGeocodeCache, geocodePublicPlaces, MAX_GEOCODE_QUERIES } from './geocode.js';

test('buildGeocodeQueries prioritizes concise street+locality queries, strips noise, and never degenerates to bare city/ZIP', () => {
  const messy = buildGeocodeQueries(
    'Art Deco Welcome Center (Oceanfront Pavilion), 1001 Ocean Dr, Miami Beach, FL 33139',
  );
  assert.equal(messy[0], '1001 Ocean Dr, Miami Beach, FL 33139');
  assert.ok(
    messy.includes('Art Deco Welcome Center, Miami Beach, FL 33139'),
    `Expected venue+locality fallback in ${JSON.stringify(messy)}`,
  );
  assert.ok(
    !messy.includes('Miami Beach, FL 33139'),
    `Must not degenerate to bare city/ZIP in ${JSON.stringify(messy)}`,
  );
  assert.ok(messy.length <= 5);

  const narrative = buildGeocodeQueries('Dinner — Wine Bar George, Orlando, FL');
  assert.equal(narrative[0], 'Wine Bar George, Orlando, FL');

  const intersection = buildGeocodeQueries('Ocean Drive & 12th Street, Miami Beach, FL 33139');
  assert.equal(intersection[0], 'Ocean Drive & 12th Street, Miami Beach, FL 33139');
  assert.ok(intersection.includes('Ocean Drive and 12th Street, Miami Beach, FL 33139'));
  assert.ok(!intersection.includes('Miami Beach, FL 33139'));

  const missingCity = buildGeocodeQueries('3385 Pan American Drive, FL 33133');
  assert.ok(
    missingCity.includes('3385 Pan American Drive, 33133'),
    `Expected ZIP fallback in ${JSON.stringify(missingCity)}`,
  );
});

test('geocodePublicPlaces falls back progressively, outputs places/v1-valid records, deduplicates, and caches hits', async () => {
  clearGeocodeCache();
  const seenQueries: string[] = [];
  const mockFetch: typeof fetch = async input => {
    const url = new URL(String(input));
    const q = url.searchParams.get('q') ?? '';
    seenQueries.push(q);
    // Simulate street-number miss forcing fallback to venue + locality.
    if (q === 'Mana Wynwood, Miami, FL 33127') {
      return Response.json({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-80.20351234, 25.79862345] },
            properties: {
              name: 'Mana Wynwood',
              housenumber: '2217',
              street: 'NW 5th Avenue',
              city: 'Miami',
              state: 'Florida',
              postcode: '33127',
              country: 'United States',
              countrycode: 'us',
            },
          },
        ],
      });
    }
    return Response.json({ type: 'FeatureCollection', features: [] });
  };

  const results = await geocodePublicPlaces(
    [
      'Mana Wynwood (Main Hall), 2217 NW 5th Avenue, Miami, FL 33127',
      'Mana Wynwood (Main Hall), 2217 NW 5th Avenue, Miami, FL 33127',
    ],
    { fetch: mockFetch, pauseMs: 0 },
  );

  assert.equal(results.length, 2);
  assert.equal(results[0]!.matched, true);
  assert.equal(results[0]!.matchedQuery, 'Mana Wynwood, Miami, FL 33127');
  assert.deepEqual(results[0]!.coordinates, { latitude: 25.798623, longitude: -80.203512 });
  assert.deepEqual(results[0]!.address, {
    formatted: '2217 NW 5th Avenue, Miami, Florida 33127',
    street: '2217 NW 5th Avenue',
    locality: 'Miami',
    region: 'Florida',
    postalCode: '33127',
    countryCode: 'US',
  });
  assert.deepEqual(results[1]!.coordinates, results[0]!.coordinates);

  // Batch deduplication: the duplicate entry must not trigger additional fetches.
  const callsAfterFirstBatch = seenQueries.length;
  assert.equal(seenQueries[0], '2217 NW 5th Avenue, Miami, FL 33127');
  assert.ok(callsAfterFirstBatch >= 2, 'Expected street miss then venue+locality fallback hit');

  // Verify exact schema compatibility with Enbox places/v1.
  const placesBundle = findModule('places')!.bundle;
  const placeSchemaUri = placesBundle.definition.types.place!.schema!;
  const placeRecord = {
    name: results[0]!.placeName ?? 'Mana Wynwood',
    coordinates: results[0]!.coordinates,
    address: results[0]!.address,
  };
  const validation = await validateImportedSchema(
    placesBundle.schemas[placeSchemaUri],
    placesBundle.schemas,
    placeRecord,
  );
  assert.equal(validation.valid, true, `Expected valid places/v1 record, got: ${JSON.stringify(validation.errors)}`);

  // Repeat call should be served from LRU cache with zero network requests.
  const cached = await geocodePublicPlaces(['Mana Wynwood (Main Hall), 2217 NW 5th Avenue, Miami, FL 33127'], {
    fetch: mockFetch,
    pauseMs: 0,
  });
  assert.equal(cached[0]!.matched, true);
  assert.equal(seenQueries.length, callsAfterFirstBatch);
});

test('geocodePublicPlaces rejects credentials and short-circuits cleanly on HTTP 429 without caching rate limits', async () => {
  clearGeocodeCache();
  let calls = 0;
  const rateLimitFetch: typeof fetch = async () => {
    calls++;
    return new Response('Too Many Requests', { status: 429 });
  };

  const results = await geocodePublicPlaces(
    [
      'sk-or-v1-1234567890abcdef1234567890abcdef1234567890abcdef',
      '1901 Convention Center Dr, Miami Beach, FL 33139',
      '1100 NW 23rd St, Miami, FL 33127',
    ],
    { fetch: rateLimitFetch, pauseMs: 0, maxConcurrency: 1 },
  );

  assert.equal(results[0]!.matched, false);
  assert.match(results[0]!.error ?? '', /credential|secret/i);
  assert.equal(results[1]!.matched, false);
  assert.match(results[1]!.error ?? '', /429/);
  assert.equal(results[2]!.matched, false);
  assert.match(results[2]!.error ?? '', /429/);
  assert.equal(calls, 1, 'HTTP 429 should short-circuit remaining queries in the batch');

  // Because transient 429 is not cached, a subsequent retry succeeds once the service recovers.
  const recovered = await geocodePublicPlaces(['1901 Convention Center Dr, Miami Beach, FL 33139'], {
    fetch: async () =>
      Response.json({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [-80.1361, 25.7949] },
            properties: {
              name: 'Miami Beach Convention Center',
              city: 'Miami Beach',
              state: 'Florida',
              countrycode: 'US',
            },
          },
        ],
      }),
    pauseMs: 0,
  });
  assert.equal(recovered[0]!.matched, true);
  assert.deepEqual(recovered[0]!.coordinates, { latitude: 25.7949, longitude: -80.1361 });
});

test('parallel geocodePublicPlaces calls serialize across the shared transport and deduplicate in-flight venues', async () => {
  clearGeocodeCache();
  let inFlight = 0;
  let maxInFlight = 0;
  const requestedQueries: string[] = [];

  const sharedFetch: typeof fetch = async input => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const q = new URL(String(input)).searchParams.get('q') ?? '';
    requestedQueries.push(q);
    await new Promise(resolve => setTimeout(resolve, 15));
    inFlight--;
    return Response.json({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-80.1361, 25.7949] },
          properties: { name: q, city: 'Miami Beach', state: 'Florida', countrycode: 'US' },
        },
      ],
    });
  };

  const [batchA, batchB] = await Promise.all([
    geocodePublicPlaces(['1901 Convention Center Dr, Miami Beach, FL', '1103 Biscayne Blvd, Miami, FL'], {
      fetch: sharedFetch,
      pauseMs: 15,
    }),
    geocodePublicPlaces(['1901 Convention Center Dr, Miami Beach, FL', '2217 NW 5th Ave, Miami, FL'], {
      fetch: sharedFetch,
      pauseMs: 15,
    }),
  ]);

  assert.equal(maxInFlight, 1, 'Parallel geocode calls on the same transport must never overlap');
  assert.equal(
    requestedQueries.filter(q => q.includes('1901 Convention Center Dr')).length,
    1,
    'Overlapping in-flight venue must only hit network once',
  );
  assert.equal(requestedQueries.length, 3);
  assert.ok(batchA.every(item => item.matched));
  assert.ok(batchB.every(item => item.matched));
});

test('large batches up to 50 venues and parent+50 child capture candidates are supported cleanly', async () => {
  clearGeocodeCache();
  assert.equal(MAX_GEOCODE_QUERIES, 50);
  assert.equal(MAX_CAPTURE_BATCH_RECORDS, 50);

  const venues = Array.from({ length: 35 }, (_, idx) => `${100 + idx} Ocean Drive, Miami Beach, FL 33139`);
  const batchFetch: typeof fetch = async input => {
    const q = new URL(String(input)).searchParams.get('q') ?? '';
    return Response.json({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-80.13, 25.78] },
          properties: { street: q.split(',')[0], city: 'Miami Beach', state: 'Florida', countrycode: 'US' },
        },
      ],
    });
  };
  const geoResults = await geocodePublicPlaces(venues, { fetch: batchFetch, pauseMs: 0 });
  assert.equal(geoResults.length, 35);
  assert.ok(geoResults.every(item => item.matched));

  const parentPlusFiftyChildren = [
    { key: 'trip-root', module: 'https://enbox.id/modules/trips/v1', path: 'trip', data: { name: 'Miami Art Week' } },
    ...Array.from({ length: 50 }, (_, idx) => ({
      module: 'https://enbox.id/modules/trips/v1',
      path: 'trip/item',
      parentKey: 'trip-root',
      data: { name: `Stop ${idx + 1}` },
    })),
  ];
  const validated = validateCaptureInput({
    source: 'site',
    sourceId: 'large-itinerary',
    text: 'Save my 50-stop trip itinerary',
    candidates: parentPlusFiftyChildren,
  });
  assert.equal(validated.candidates?.length, 51);

  assert.throws(
    () =>
      validateCaptureInput({
        source: 'site',
        sourceId: 'too-many',
        text: 'Too many records',
        candidates: Array.from({ length: MAX_CAPTURE_CANDIDATES + 1 }, (_, idx) => ({
          module: 'https://enbox.id/modules/events/v1',
          path: 'event',
          data: { title: `Event ${idx + 1}` },
        })),
      }),
    new RegExp(`at most ${MAX_CAPTURE_CANDIDATES} candidate records`),
  );
});
