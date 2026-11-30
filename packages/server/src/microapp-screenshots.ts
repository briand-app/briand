import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, resolve, sep } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page, type Route } from 'playwright-core';
import type { AppPreviewScreenshot } from '@briand/shared/app-artifacts';
import type { PersonalAppManifest } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';

export const MAX_PREVIEW_SCREENSHOTS = 4;
export const MAX_PREVIEW_BYTES_EACH = 400_000;
export const MAX_PREVIEW_BYTES_TOTAL = 2_000_000;

const DEFAULT_TIMEOUT_MS = 25_000;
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

const SAFE_VIEW_BUTTON_PATTERN = /\b(view|map|list|calendar|board|chart|timeline|stats|grid|summary|route|day|schedule|analytics)\b/i;
const MUTATING_BUTTON_PATTERN = /\b(delete|remove|reset|clear|disconnect|logout|sign\s*out|cancel|close|submit|save|create|add|edit|connect)\b/i;

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const OFFLINE_TILE_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">',
  '<rect width="256" height="256" fill="#f3efe4"/>',
  '<rect x="18" y="24" width="84" height="62" rx="10" fill="#e1ecd6"/>',
  '<path d="M0 96 H256 M0 184 H256 M92 0 V256 M192 0 V256" stroke="#ded6c6" stroke-width="6"/>',
  '<path d="M0 144 C72 132, 168 158, 256 138" stroke="#c8d9eb" stroke-width="10" fill="none"/>',
  '</svg>',
].join('');

const DEMO_PHOTON_GEOJSON = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-81.3792, 28.5383] },
      properties: { name: 'Downtown Orlando', city: 'Orlando', state: 'Florida', country: 'United States' },
    },
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-81.4678, 28.4743] },
      properties: { name: 'Universal Orlando', city: 'Orlando', state: 'Florida', country: 'United States' },
    },
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-81.5812, 28.4195] },
      properties: { name: 'Lake Buena Vista', city: 'Orlando', state: 'Florida', country: 'United States' },
    },
  ],
};

const DEMO_NOMINATIM_RESULTS = [
  { lat: '28.5383', lon: '-81.3792', display_name: 'Orlando, Orange County, Florida, United States' },
  { lat: '28.4743', lon: '-81.4678', display_name: 'Universal Orlando, Orlando, Florida, United States' },
];

const DEMO_WEATHER_JSON = {
  latitude: 28.54,
  longitude: -81.38,
  timezone: 'America/New_York',
  current: { temperature_2m: 24.5, weather_code: 1, wind_speed_10m: 9.2 },
  daily: {
    time: ['2026-11-27', '2026-11-28', '2026-11-29'],
    temperature_2m_max: [26.4, 27.1, 25.8],
    temperature_2m_min: [15.9, 16.3, 15.1],
    weather_code: [1, 2, 0],
  },
};

const DEMO_FX_JSON = {
  amount: 1,
  base: 'USD',
  date: '2026-11-27',
  rates: { EUR: 0.92, GBP: 0.79, JPY: 152.4, CAD: 1.39 },
};

export function sanitizePreviewScreenshots(raw: unknown): AppPreviewScreenshot[] {
  if (!Array.isArray(raw)) return [];
  const kept: AppPreviewScreenshot[] = [];
  let totalBytes = 0;

  for (const item of raw) {
    if (kept.length >= MAX_PREVIEW_SCREENSHOTS) break;
    if (!isRecord(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim().slice(0, 64) : '';
    const caption = typeof item.caption === 'string' ? item.caption.trim().slice(0, 120) : '';
    const width = item.width;
    const height = item.height;
    const mimeType = item.mimeType;
    const data = typeof item.data === 'string' ? item.data.trim() : '';

    if (
      !id ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id) ||
      !caption ||
      !Number.isInteger(width) ||
      (width as number) <= 0 ||
      (width as number) > 4096 ||
      !Number.isInteger(height) ||
      (height as number) <= 0 ||
      (height as number) > 4096 ||
      mimeType !== 'image/jpeg' ||
      !data
    ) {
      continue;
    }

    const decoded = Buffer.from(data, 'base64');
    if (decoded.byteLength === 0 || decoded.byteLength > MAX_PREVIEW_BYTES_EACH) continue;
    if (totalBytes + decoded.byteLength > MAX_PREVIEW_BYTES_TOTAL) break;

    totalBytes += decoded.byteLength;
    kept.push({
      id,
      caption,
      width: width as number,
      height: height as number,
      mimeType: 'image/jpeg',
      data: decoded.toString('base64'),
    });
  }

  return kept;
}

function resolveChromiumExecutable(): string | undefined {
  const candidates = [
    process.env.ENBOX_SCREENSHOT_CHROMIUM?.trim(),
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

async function startDistServer(distDir: string): Promise<{ server: Server; baseUrl: string }> {
  const root = resolve(distDir);
  const server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname);
      const targetPath = resolve(root, `.${pathname}`);
      if (targetPath !== root && !targetPath.startsWith(`${root}${sep}`)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const data = await readFile(targetPath);
      const contentType = MIME_BY_EXT[extname(targetPath).toLowerCase()] ?? 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
      res.end(data);
    } catch {
      res.writeHead(404);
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

  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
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
  if (host === 'photon.komoot.io') {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify(DEMO_PHOTON_GEOJSON),
    });
    return;
  }
  if (host === 'nominatim.openstreetmap.org') {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify(DEMO_NOMINATIM_RESULTS),
    });
    return;
  }
  if (host === 'api.open-meteo.com') {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify(DEMO_WEATHER_JSON),
    });
    return;
  }
  if (host === 'api.frankfurter.dev') {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: cors,
      body: JSON.stringify(DEMO_FX_JSON),
    });
    return;
  }

  await route.abort();
}

interface CandidateButton {
  label: string;
  x: number;
  y: number;
}

async function findSafeViewCandidates(page: Page, seenLabels: Set<string>): Promise<CandidateButton[]> {
  const candidates = await page.evaluate(() => {
    const selectors = '[role="tab"], nav button, header button, [aria-pressed], button';
    const els = Array.from(document.querySelectorAll<HTMLElement>(selectors));
    const results: Array<{ label: string; x: number; y: number; priority: number }> = [];
    const seen = new Set<HTMLElement>();

    for (const el of els) {
      if (seen.has(el)) continue;
      seen.add(el);
      if ((el as HTMLButtonElement).disabled) continue;
      if (el.getAttribute('aria-disabled') === 'true') continue;
      if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true') continue;
      if (el.closest('[hidden]') || el.closest('.leaflet-control-container')) continue;

      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;

      const rect = el.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 12) continue;
      if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= window.innerHeight || rect.left >= window.innerWidth) continue;

      const label = (el.getAttribute('aria-label') || el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!label || label.length > 48) continue;

      const isTabLike =
        el.getAttribute('role') === 'tab' ||
        el.hasAttribute('aria-pressed') ||
        Boolean(el.closest('nav, header'));

      results.push({
        label,
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        priority: isTabLike ? 0 : 1,
      });
    }
    return results;
  });

  const filtered: CandidateButton[] = [];
  candidates.sort((a, b) => a.priority - b.priority);
  for (const item of candidates) {
    if (MUTATING_BUTTON_PATTERN.test(item.label)) continue;
    if (item.priority === 1 && !SAFE_VIEW_BUTTON_PATTERN.test(item.label)) continue;
    const norm = item.label.toLowerCase();
    if (seenLabels.has(norm) || filtered.some(existing => existing.label.toLowerCase() === norm)) continue;
    filtered.push({ label: item.label, x: item.x, y: item.y });
    if (filtered.length >= 4) break;
  }
  return filtered;
}

function slugId(label: string, fallback: string): string {
  const cleaned = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return cleaned || fallback;
}

export async function captureAppPreviews(
  distDir: string,
  options?: { manifest?: PersonalAppManifest; timeoutMs?: number; maxScreenshots?: number },
): Promise<AppPreviewScreenshot[]> {
  const timeoutMs = Math.max(5_000, options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxScreenshots = Math.max(1, Math.min(MAX_PREVIEW_SCREENSHOTS, options?.maxScreenshots ?? MAX_PREVIEW_SCREENSHOTS));
  const width = 1280;
  const height = 800;

  let timedOut = false;
  let server: Server | undefined;
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;

  const timer = setTimeout(() => {
    timedOut = true;
    void context?.close().catch(() => {});
    void browser?.close().catch(() => {});
  }, timeoutMs);

  try {
    const started = await startDistServer(distDir);
    server = started.server;

    const executablePath = resolveChromiumExecutable();
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: CHROMIUM_ARGS,
    });
    if (timedOut) return [];

    context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
      ignoreHTTPSErrors: false,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6_000);

    await page.route('https://**', route => void fulfillOfflineRoute(route, route.request().url()));
    await page.route('http://**', route => {
      const url = route.request().url();
      if (url.startsWith(`${started.baseUrl}/`) || url === started.baseUrl) {
        return void route.continue();
      }
      return void route.abort();
    });

    await page.goto(`${started.baseUrl}/?demo=1`, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    await page.waitForFunction(
      () => {
        const app = document.getElementById('app');
        if (!app) return false;
        return app.children.length > 0 || (app.textContent?.trim().length ?? 0) > 0;
      },
      { timeout: 6_000 },
    ).catch(() => {});
    await page.waitForTimeout(600);
    if (timedOut) return [];

    const shots: AppPreviewScreenshot[] = [];
    const seenHashes = new Set<string>();
    let totalBytes = 0;

    const takeShot = async (id: string, caption: string): Promise<boolean> => {
      if (timedOut || shots.length >= maxScreenshots) return false;
      let buf = await page.screenshot({ type: 'jpeg', quality: 78 });
      if (buf.byteLength > MAX_PREVIEW_BYTES_EACH) {
        buf = await page.screenshot({ type: 'jpeg', quality: 60 });
      }
      if (buf.byteLength === 0 || buf.byteLength > MAX_PREVIEW_BYTES_EACH) return false;
      if (totalBytes + buf.byteLength > MAX_PREVIEW_BYTES_TOTAL) return false;

      const digest = createHash('sha256').update(buf).digest('hex');
      if (seenHashes.has(digest)) return false;

      seenHashes.add(digest);
      totalBytes += buf.byteLength;
      shots.push({
        id,
        caption,
        width,
        height,
        mimeType: 'image/jpeg',
        data: buf.toString('base64'),
      });
      return true;
    };

    await takeShot('overview', 'Overview (demo data)');

    const seenLabels = new Set<string>();
    let interactiveCaptured = 0;
    for (let step = 0; step < 3 && interactiveCaptured < 2 && shots.length < maxScreenshots && !timedOut; step++) {
      const candidates = await findSafeViewCandidates(page, seenLabels);
      const next = candidates[0];
      if (!next) break;
      seenLabels.add(next.label.toLowerCase());
      await page.mouse.click(next.x, next.y).catch(() => {});
      await page.waitForTimeout(450);
      const captured = await takeShot(
        slugId(next.label, `view-${step + 1}`),
        `${next.label} (demo data)`,
      );
      if (captured) interactiveCaptured += 1;
    }

    if (shots.length < 2 && shots.length < maxScreenshots && !timedOut) {
      await page.emulateMedia({ colorScheme: 'dark' }).catch(() => {});
      await page.evaluate(() => {
        document.documentElement.dataset.theme = 'dark';
      }).catch(() => {});
      await page.waitForTimeout(300);
      await takeShot('dark-theme', 'Dark theme (demo data)');
    }

    return sanitizePreviewScreenshots(shots);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    if (server) {
      await new Promise<void>(resolveClose => server!.close(() => resolveClose()));
    }
  }
}
