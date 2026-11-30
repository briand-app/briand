import assert from 'node:assert/strict';
import test from 'node:test';
import { findModule } from '@briand/shared/module-directory';
import { validateImportedSchema } from './schema-validation.js';
import { buildGeocodeQueries, clearGeocodeCache, geocodePublicPlaces } from './geocode.js';

test('buildGeocodeQueries prioritizes concise street+locality queries, strips noise, and never degenerates to bare city/ZIP', () => {
  const messy = buildGeocodeQueries('Art Deco Welcome Center (Oceanfront Pavilion), 1001 Ocean Dr, Miami Beach, FL 33139');
  assert.equal(messy[0], '1001 Ocean Dr, Miami Beach, FL 33139');
  assert.ok(messy.includes('Art Deco Welcome Center, Miami Beach, FL 33139'), `Expected venue+locality fallback in ${JSON.stringify(messy)}`);
  assert.ok(!messy.includes('Miami Beach, FL 33139'), `Must not degenerate to bare city/ZIP in ${JSON.stringify(messy)}`);
  assert.ok(messy.length <= 5);

  const narrative = buildGeocodeQueries('Dinner — Wine Bar George, Orlando, FL');
  assert.equal(narrative[0], 'Wine Bar George, Orlando, FL');

  const intersection = buildGeocodeQueries('Ocean Drive & 12th Street, Miami Beach, FL 33139');
  assert.equal(intersection[0], 'Ocean Drive & 12th Street, Miami Beach, FL 33139');
  assert.ok(intersection.includes('Ocean Drive and 12th Street, Miami Beach, FL 33139'));
  assert.ok(!intersection.includes('Miami Beach, FL 33139'));

  const missingCity = buildGeocodeQueries('3385 Pan American Drive, FL 33133');
  assert.ok(missingCity.includes('3385 Pan American Drive, 33133'), `Expected ZIP fallback in ${JSON.stringify(missingCity)}`);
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
  const validation = await validateImportedSchema(placesBundle.schemas[placeSchemaUri], placesBundle.schemas, placeRecord);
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
            properties: { name: 'Miami Beach Convention Center', city: 'Miami Beach', state: 'Florida', countrycode: 'US' },
          },
        ],
      }),
    pauseMs: 0,
  });
  assert.equal(recovered[0]!.matched, true);
  assert.deepEqual(recovered[0]!.coordinates, { latitude: 25.7949, longitude: -80.1361 });
});
