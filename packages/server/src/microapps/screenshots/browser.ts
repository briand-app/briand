import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, resolve, sep } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page, type Route } from 'playwright-core';
import { utcDateString } from '../../microapp-fixtures.js';
import { readRegularFileInsideDirNoFollow } from '../../worker-sandbox.js';

const MAX_DIST_SERVE_BYTES = 16 * 1024 * 1024;

const CHROMIUM_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-background-networking',
  '--disable-extensions',
  '--disable-sync',
  '--no-first-run',
  '--mute-audio',
];

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const OFFLINE_TILE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#f2efe8"/><path d="M0 92H256M96 0V256" stroke="#fff" stroke-width="6"/><path d="M0 150Q128 135 256 145" stroke="#bad4ea" stroke-width="12" fill="none"/></svg>';

const MAP_TILE_HOST_RE =
  /(?:^|\.)(?:arcgisonline\.com|tile\.openstreetmap\.(?:org|fr|de)|tile\.opentopomap\.org)|\.tile\./i;
const MAP_TILE_PATH_RE = /\/MapServer\/tile\/\d+\/\d+\/\d+$|\/\d+\/\d+\/\d+(?:@\d+x)?\.(?:png|jpe?g|webp)$/i;
const isMapTileRequest = (parsed: URL): boolean =>
  MAP_TILE_HOST_RE.test(parsed.hostname) || MAP_TILE_PATH_RE.test(parsed.pathname);

const SAMPLE_DEMO_GEO_POINTS = (
  [
    [-80.1918, 25.7743, 'Downtown Arts District', 'Miami'],
    [-80.1335, 25.7955, 'Waterfront Pavilion', 'Miami Beach'],
    [-80.1993, 25.8011, 'Wynwood Walls Plaza', 'Miami'],
    [-80.1929, 25.8132, 'Design District Gallery', 'Miami'],
    [-80.2374, 25.7271, 'Bayfront Terrace', 'Coconut Grove'],
  ] as const
).map(([lon, lat, name, city]) => ({ lon, lat, name, city, state: 'Florida', country: 'United States' }));

function pickDemoGeoPoints(query: string) {
  const hash = createHash('sha256')
    .update(query.trim().toLowerCase() || 'default')
    .digest();
  const offset = hash[0]! % SAMPLE_DEMO_GEO_POINTS.length;
  return Array.from({ length: 3 }, (_, i) => SAMPLE_DEMO_GEO_POINTS[(offset + i) % SAMPLE_DEMO_GEO_POINTS.length]!);
}

const OFFLINE_JSON_MOCKS: Record<string, (url: URL) => unknown> = {
  'geocode.arcgis.com': url => ({
    spatialReference: { wkid: 4326, latestWkid: 4326 },
    candidates: pickDemoGeoPoints(url.searchParams.get('SingleLine') ?? url.searchParams.get('singleLine') ?? '').map(
      p => ({
        address: `${p.name}, ${p.city}, ${p.state}`,
        location: { x: p.lon, y: p.lat },
        score: 100,
      }),
    ),
  }),
  'photon.komoot.io': url => ({
    type: 'FeatureCollection',
    features: pickDemoGeoPoints(url.searchParams.get('q') ?? '').map(p => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
      properties: { name: p.name, city: p.city, state: p.state, country: p.country },
    })),
  }),
  'geocoding-api.open-meteo.com': url => {
    const pt = pickDemoGeoPoints(url.searchParams.get('name') ?? '')[0]!;
    return {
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
    };
  },
  'api.open-meteo.com': () => ({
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
  }),
  'api.frankfurter.dev': () => ({
    amount: 1,
    base: 'USD',
    date: utcDateString(0),
    rates: { EUR: 0.92, GBP: 0.79, JPY: 152.4, CAD: 1.39 },
  }),
};

export interface ExternalRequestTracker {
  countsByUrl: Map<string, number>;
  totalNonTileApiRequests: number;
}

async function fulfillOfflineRoute(route: Route, parsed: URL): Promise<void> {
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
  const mock = OFFLINE_JSON_MOCKS[parsed.hostname.toLowerCase()];
  if (mock) {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify(mock(parsed)),
    });
    return;
  }
  await route.abort();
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
      let parsed: URL;
      try {
        parsed = new URL(route.request().url());
      } catch {
        void route.abort();
        return;
      }
      if (!isMapTileRequest(parsed)) {
        const key = `${parsed.origin}${parsed.pathname}${parsed.search}`.slice(0, 300);
        tracker.totalNonTileApiRequests += 1;
        tracker.countsByUrl.set(key, (tracker.countsByUrl.get(key) ?? 0) + 1);
      }
      if (parsed.protocol === 'https:') void fulfillOfflineRoute(route, parsed);
      else void route.abort();
    },
  );
}

/** Runs an async cleanup step with a hard upper bound so hung browser/socket teardowns never wedge CI or builders. */
export async function closeWithTimeout(task: () => Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(task)
        .then(
          () => true,
          () => true,
        ),
      new Promise<boolean>(resolveTimeout => {
        handle = setTimeout(() => resolveTimeout(false), timeoutMs);
        handle.unref?.();
      }),
    ]);
  } finally {
    if (handle) clearTimeout(handle);
  }
}

export async function forceCloseBrowser(browser: Browser, graceMs: number): Promise<void> {
  const closed = await closeWithTimeout(() => browser.close(), graceMs);
  try {
    const proc = (
      browser as unknown as {
        process?: () => { exitCode?: number | null; signalCode?: string | null; kill?: (sig: string) => void } | null;
      }
    ).process?.();
    if (!closed || (proc != null && proc.exitCode === null && proc.signalCode === null)) proc?.kill?.('SIGKILL');
  } catch {
    // Process may have already exited.
  }
}

export async function launchHeadlessChromium(timeoutMs: number, isTimedOut: () => boolean): Promise<Browser> {
  const executablePath = [
    process.env.ENBOX_SCREENSHOT_CHROMIUM?.trim(),
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find((value): value is string => Boolean(value) && existsSync(value!));
  const launchStarted = Date.now();
  const launchBrowser = () =>
    chromium.launch({
      headless: true,
      timeout: Math.min(45_000, Math.max(5_000, timeoutMs - (Date.now() - launchStarted))),
      ...(executablePath ? { executablePath } : {}),
      args: CHROMIUM_ARGS,
    });
  try {
    return await launchBrowser();
  } catch (launchError) {
    const launchMsg = launchError instanceof Error ? launchError.message : String(launchError);
    if (
      !isTimedOut() &&
      /Timeout \d+ms exceeded/i.test(launchMsg) &&
      timeoutMs - (Date.now() - launchStarted) >= 15_000
    ) {
      return await launchBrowser();
    }
    throw launchError;
  }
}

function parseDistHeaders(raw: string): Record<string, string> {
  const headers: Record<string, string> = {};
  let inWildcard = false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      inWildcard = trimmed === '/*' || trimmed === '*';
      continue;
    }
    const colon = inWildcard ? trimmed.indexOf(':') : -1;
    if (colon > 0) headers[trimmed.slice(0, colon).trim()] = trimmed.slice(colon + 1).trim();
  }
  return headers;
}

export async function startDistServer(distDir: string): Promise<{ server: Server; baseUrl: string }> {
  const root = resolve(distDir);
  const extraHeaders = await readRegularFileInsideDirNoFollow(root, ['_headers'], 64 * 1024)
    .then(bytes => parseDistHeaders(bytes.toString('utf8')))
    .catch(() => ({}));

  const server = createServer(async (req, res) => {
    try {
      const rawPathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
      const pathname = rawPathname === '/' ? '/index.html' : rawPathname;
      const targetPath = resolve(root, `.${pathname}`);
      if (pathname === '/_headers' || (targetPath !== root && !targetPath.startsWith(`${root}${sep}`))) {
        res.writeHead(404, { Connection: 'close' });
        res.end();
        return;
      }
      const segments = pathname.split('/').filter(Boolean);
      if (segments.length === 0) {
        res.writeHead(404, { Connection: 'close' });
        res.end();
        return;
      }
      const data = await readRegularFileInsideDirNoFollow(root, segments, MAX_DIST_SERVE_BYTES);
      res.writeHead(200, {
        ...extraHeaders,
        'Content-Type': MIME_BY_EXT[extname(targetPath).toLowerCase()] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
        Connection: 'close',
      });
      res.end(data);
    } catch {
      res.writeHead(404, { Connection: 'close' });
      res.end();
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

export async function closeDistServer(server: Server): Promise<void> {
  await closeWithTimeout(
    () =>
      new Promise<void>(resolveClose => {
        try {
          server.close(() => resolveClose());
        } catch {
          resolveClose();
        }
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
        server.unref();
      }),
    2_000,
  );
}

export async function waitForAppSettled(page: Page, settleMs = 550): Promise<void> {
  await page
    .waitForFunction(
      () => {
        if (document.getElementById('runtime-dot')?.dataset.state === 'error') return true;
        if (document.getElementById('runtime-welcome-status')?.dataset.tone === 'error') return true;
        const app = document.getElementById('app');
        if (app && !app.hidden && (app.children.length > 0 || (app.textContent?.trim().length ?? 0) > 0)) return true;
        const welcome = document.getElementById('runtime-welcome');
        return Boolean(welcome && !welcome.hidden && (welcome.textContent?.trim().length ?? 0) > 0);
      },
      { timeout: 15_000 },
    )
    .catch(() => {});
  await page.waitForTimeout(settleMs);
}
