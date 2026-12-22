import { createHash } from 'node:crypto';
import type { BrowserContext, Route } from 'playwright-core';
import { SAMPLE_DEMO_GEO_POINTS, utcDateString } from '../../microapp-fixtures.js';

const OFFLINE_TILE_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">',
  '<rect width="256" height="256" fill="#f2efe8"/>',
  '<rect x="16" y="20" width="84" height="58" rx="8" fill="#dcebd0"/>',
  '<rect x="162" y="156" width="76" height="68" rx="8" fill="#dcebd0"/>',
  '<g fill="#e7e1d5">',
  '<rect x="114" y="22" width="44" height="26" rx="3"/><rect x="172" y="22" width="60" height="32" rx="3"/>',
  '<rect x="18" y="106" width="54" height="34" rx="3"/><rect x="112" y="106" width="64" height="28" rx="3"/>',
  '<rect x="26" y="196" width="52" height="38" rx="3"/>',
  '</g>',
  '<path d="M0 92 H256 M0 182 H256 M96 0 V256 M196 0 V256" stroke="#ffffff" stroke-width="7"/>',
  '<path d="M0 92 H256 M96 0 V256" stroke="#e4c99b" stroke-width="2.5"/>',
  '<path d="M0 148 C68 134, 168 164, 256 140" stroke="#bad4ea" stroke-width="14" fill="none"/>',
  '</svg>',
].join('');

function pickDemoGeoPoints(query: string) {
  const digest = createHash('sha256')
    .update(query.trim().toLowerCase() || 'default')
    .digest();
  const offset = digest[0]! % SAMPLE_DEMO_GEO_POINTS.length;
  return Array.from({ length: 3 }, (_, i) => SAMPLE_DEMO_GEO_POINTS[(offset + i) % SAMPLE_DEMO_GEO_POINTS.length]!);
}

function buildDemoWeatherJson() {
  return {
    latitude: 25.77,
    longitude: -80.19,
    timezone: 'America/New_York',
    current: { temperature_2m: 25.2, weather_code: 1, wind_speed_10m: 9.2 },
    daily: {
      time: Array.from({ length: 7 }, (_, i) => utcDateString(i)),
      temperature_2m_max: [27.4, 28.1, 26.8, 27.0, 26.5, 27.9, 28.3],
      temperature_2m_min: [19.9, 20.3, 19.1, 19.5, 19.2, 20.0, 20.4],
      weather_code: [1, 2, 0, 1, 2, 1, 0],
    },
  };
}

function buildDemoFxJson() {
  return {
    amount: 1,
    base: 'USD',
    date: utcDateString(0),
    rates: { EUR: 0.92, GBP: 0.79, JPY: 152.4, CAD: 1.39 },
  };
}

function isMapTileRequest(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'server.arcgisonline.com' ||
    host.endsWith('.arcgisonline.com') ||
    host === 'tile.openstreetmap.org' ||
    host.endsWith('.tile.openstreetmap.org') ||
    host.endsWith('.tile.openstreetmap.fr') ||
    host === 'tile.openstreetmap.de' ||
    host.endsWith('.tile.opentopomap.org') ||
    /\.tile\./i.test(host)
  ) {
    return true;
  }
  return (
    /\/MapServer\/tile\/\d+\/\d+\/\d+(?:\?|$)/i.test(parsed.pathname) ||
    /\/\d+\/\d+\/\d+(?:@\d+x)?\.(?:png|jpg|jpeg|webp)(?:\?|$)/i.test(parsed.pathname)
  );
}

async function fulfillOfflineRoute(route: Route, rawUrl: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    await route.abort();
    return;
  }

  const cors = { 'Access-Control-Allow-Origin': '*' };
  if (isMapTileRequest(parsed)) {
    await route.fulfill({
      status: 200,
      contentType: 'image/svg+xml',
      headers: { ...cors, 'Cache-Control': 'public, max-age=3600' },
      body: OFFLINE_TILE_SVG,
    });
    return;
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'geocode.arcgis.com') {
    const pts = pickDemoGeoPoints(parsed.searchParams.get('SingleLine') ?? parsed.searchParams.get('singleLine') ?? '');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify({
        spatialReference: { wkid: 4326, latestWkid: 4326 },
        candidates: pts.map(p => ({
          address: `${p.name}, ${p.city}, ${p.state}`,
          location: { x: p.lon, y: p.lat },
          score: 100,
        })),
      }),
    });
    return;
  }
  if (host === 'photon.komoot.io') {
    const pts = pickDemoGeoPoints(parsed.searchParams.get('q') ?? '');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify({
        type: 'FeatureCollection',
        features: pts.map(p => ({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
          properties: { name: p.name, city: p.city, state: p.state, country: p.country },
        })),
      }),
    });
    return;
  }
  if (host === 'nominatim.openstreetmap.org') {
    const pts = pickDemoGeoPoints(parsed.searchParams.get('q') ?? '');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify(
        pts.map(p => ({
          lat: String(p.lat),
          lon: String(p.lon),
          display_name: `${p.name}, ${p.city}, ${p.state}, ${p.country}`,
        })),
      ),
    });
    return;
  }
  if (host === 'geocoding-api.open-meteo.com') {
    const pt = pickDemoGeoPoints(parsed.searchParams.get('name') ?? '')[0]!;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify({
        results: [
          {
            name: pt.city,
            latitude: pt.lat,
            longitude: pt.lon,
            country: pt.country,
            country_code: 'US',
            admin1: pt.state,
            timezone: 'America/New_York',
          },
        ],
      }),
    });
    return;
  }
  if (host === 'api.open-meteo.com') {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify(buildDemoWeatherJson()),
    });
    return;
  }
  if (host === 'api.frankfurter.dev') {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify(buildDemoFxJson()),
    });
    return;
  }

  await route.abort();
}

export interface ExternalRequestTracker {
  countsByUrl: Map<string, number>;
  totalNonTileApiRequests: number;
}

function recordExternalRequest(tracker: ExternalRequestTracker, rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return;
  }
  if (isMapTileRequest(parsed)) return;
  const key = `${parsed.origin}${parsed.pathname}${parsed.search}`.slice(0, 300);
  tracker.totalNonTileApiRequests += 1;
  tracker.countsByUrl.set(key, (tracker.countsByUrl.get(key) ?? 0) + 1);
}

export async function attachOfflineRoutes(
  context: BrowserContext,
  baseUrl: string,
  tracker: ExternalRequestTracker,
): Promise<void> {
  const localOrigin = new URL(baseUrl).origin;
  await context.route(
    url => url.protocol === 'https:' || (url.protocol === 'http:' && url.origin !== localOrigin),
    route => {
      const url = route.request().url();
      recordExternalRequest(tracker, url);
      if (url.startsWith('https://')) {
        void fulfillOfflineRoute(route, url);
      } else {
        void route.abort();
      }
    },
  );
}
