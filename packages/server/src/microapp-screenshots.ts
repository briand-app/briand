import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, resolve, sep } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page, type Route } from 'playwright-core';
import {
  sanitizeAppVerificationChecks,
  type AppPreviewScreenshot,
  type AppRuntimeCheck,
  type AppRuntimeCheckResult,
  type AppVerificationSummary,
} from '@briand/shared/app-artifacts';
import type { PersonalAppManifest } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import { collectWorkspaceSnapshot, extractFixtureDisplayTokens, runAppIntentChecks } from './microapp-intent-checks.js';

export const MAX_PREVIEW_SCREENSHOTS = 6;
export const MAX_PREVIEW_BYTES_EACH = 400_000;
export const MAX_PREVIEW_BYTES_TOTAL = 2_400_000;

export const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;
export const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;

export type AppRuntimeIssueCode =
  | 'PAGE_ERROR'
  | 'CONSOLE_ERROR'
  | 'BLANK_RENDER'
  | 'MISSING_DEMO_DATA'
  | 'EMPTY_MAP'
  | 'RUNAWAY_FETCH_LOOP'
  | 'COLLAPSED_MAP'
  | 'MOBILE_OVERFLOW'
  | 'BROKEN_SPLASH'
  | 'INTENT_CHECK_FAILED';

export interface AppRuntimeIssue {
  severity: 'error' | 'warning';
  code: AppRuntimeIssueCode;
  message: string;
}

export interface AppPreviewCaptureReport {
  previews: AppPreviewScreenshot[];
  issues: AppRuntimeIssue[];
  checks: AppRuntimeCheckResult[];
  timedOut: boolean;
  verification: AppVerificationSummary;
}

const RUNAWAY_SAME_URL_THRESHOLD = 6;
const RUNAWAY_TOTAL_API_THRESHOLD = 40;
const MOBILE_OVERFLOW_TOLERANCE_PX = 48;
const FATAL_CONSOLE_ERROR_PATTERN =
  /\b(?:maximum update depth exceeded|too many re-renders|invalid hook call|uncaught|typeerror|referenceerror|rangeerror|syntaxerror|objects are not valid as a react child|map container is already initialized|map container not found)\b/i;

export function formatRuntimeIssuesForRepair(issues: readonly AppRuntimeIssue[]): string {
  const blocking = issues.filter(item => item.severity === 'error');
  const list = blocking.length ? blocking : issues;
  return [
    'The built app failed headless runtime verification in demo mode. Fix every runtime issue below while preserving working features:',
    ...list.slice(0, 12).map((issue, idx) => `${idx + 1}. [${issue.code}] ${issue.message}`),
  ].join('\n');
}

const DEFAULT_TIMEOUT_MS = 45_000;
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

const SAFE_VIEW_BUTTON_PATTERN =
  /\b(view|map|list|calendar|board|chart|timeline|stats|grid|summary|route|day|schedule|analytics)\b/i;
const MUTATING_BUTTON_PATTERN =
  /\b(delete|remove|reset|clear|disconnect|logout|sign\s*out|cancel|close|submit|save|create|add|edit|connect)\b/i;

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/** Runs an async cleanup step with a hard upper bound so hung browser/socket teardowns never wedge CI or builders. */
export async function closeWithTimeout(task: () => Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  try {
    const settled = await Promise.race([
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
    return settled;
  } finally {
    if (handle) clearTimeout(handle);
  }
}

async function forceCloseBrowser(browser: Browser, graceMs: number): Promise<void> {
  const closed = await closeWithTimeout(() => browser.close(), graceMs);
  try {
    const proc = (
      browser as unknown as {
        process?: () => { exitCode?: number | null; signalCode?: string | null; kill?: (sig: string) => void } | null;
      }
    ).process?.();
    const stillAlive = proc != null && proc.exitCode === null && proc.signalCode === null;
    if (!closed || stillAlive) {
      proc?.kill?.('SIGKILL');
    }
  } catch {
    // Process may have already exited.
  }
}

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

const DEMO_GEO_POINTS = [
  {
    lon: -80.1918,
    lat: 25.7743,
    name: 'Downtown Arts District',
    city: 'Miami',
    state: 'Florida',
    country: 'United States',
  },
  {
    lon: -80.1335,
    lat: 25.7955,
    name: 'Waterfront Pavilion',
    city: 'Miami Beach',
    state: 'Florida',
    country: 'United States',
  },
  {
    lon: -80.1993,
    lat: 25.8011,
    name: 'Wynwood Walls Plaza',
    city: 'Miami',
    state: 'Florida',
    country: 'United States',
  },
  {
    lon: -80.1929,
    lat: 25.8132,
    name: 'Design District Gallery',
    city: 'Miami',
    state: 'Florida',
    country: 'United States',
  },
  {
    lon: -80.2374,
    lat: 25.7271,
    name: 'Bayfront Terrace',
    city: 'Coconut Grove',
    state: 'Florida',
    country: 'United States',
  },
] as const;

function pickDemoGeoPoints(query: string) {
  const digest = createHash('sha256')
    .update(query.trim().toLowerCase() || 'default')
    .digest();
  const offset = digest[0]! % DEMO_GEO_POINTS.length;
  return Array.from({ length: 3 }, (_, i) => DEMO_GEO_POINTS[(offset + i) % DEMO_GEO_POINTS.length]!);
}

function demoUtcDate(dayOffset: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + dayOffset))
    .toISOString()
    .slice(0, 10);
}

function buildDemoWeatherJson() {
  return {
    latitude: 25.77,
    longitude: -80.19,
    timezone: 'America/New_York',
    current: { temperature_2m: 25.2, weather_code: 1, wind_speed_10m: 9.2 },
    daily: {
      time: Array.from({ length: 7 }, (_, i) => demoUtcDate(i)),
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
    date: demoUtcDate(0),
    rates: { EUR: 0.92, GBP: 0.79, JPY: 152.4, CAD: 1.39 },
  };
}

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
    const viewport = item.viewport === 'desktop' || item.viewport === 'mobile' ? item.viewport : undefined;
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
      ...(viewport ? { viewport } : {}),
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
        res.writeHead(404, { Connection: 'close' });
        res.end();
        return;
      }
      const data = await readFile(targetPath);
      const contentType = MIME_BY_EXT[extname(targetPath).toLowerCase()] ?? 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store', Connection: 'close' });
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
      if (el.closest('[hidden]') || el.closest('.leaflet-control-container') || el.closest('#runtime-dock')) continue;

      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;

      const rect = el.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 12) continue;
      if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= window.innerHeight || rect.left >= window.innerWidth)
        continue;

      const label = (el.getAttribute('aria-label') || el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!label || label.length > 48) continue;

      const isTabLike =
        el.getAttribute('role') === 'tab' || el.hasAttribute('aria-pressed') || Boolean(el.closest('nav, header'));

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
  const cleaned = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || fallback;
}

interface ExternalRequestTracker {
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

async function attachOfflineRoutes(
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

async function inspectDomHealth(
  page: Page,
  options: { checkMobileOverflow?: boolean; allowWelcome?: boolean } = {},
): Promise<{
  blank: boolean;
  runtimeError?: string;
  collapsedMaps: Array<{ width: number; height: number }>;
  mobileOverflowPx: number;
  scrollWidth: number;
  innerWidth: number;
  hasVisibleButton: boolean;
}> {
  return page.evaluate(
    ({ checkOverflow, allowWelcome }) => {
      const dot = document.getElementById('runtime-dot');
      const welcomeStatus = document.getElementById('runtime-welcome-status');
      const isRuntimeError = dot?.dataset.state === 'error' || welcomeStatus?.dataset.tone === 'error';
      const rawRuntimeError = isRuntimeError
        ? (
            document.getElementById('runtime-status')?.textContent ||
            document.getElementById('runtime-dock-status')?.textContent ||
            document.querySelector('#app [role="alert"]')?.textContent ||
            'The app could not render.'
          )
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 400)
        : undefined;

      const app = document.getElementById('app');
      const welcome = document.getElementById('runtime-welcome');
      const visibleRoot = app && !app.hidden ? app : allowWelcome && welcome && !welcome.hidden ? welcome : null;

      let blank = true;
      let hasVisibleButton = false;
      if (visibleRoot) {
        const rect = visibleRoot.getBoundingClientRect();
        const textLen = (visibleRoot.innerText || visibleRoot.textContent || '').trim().length;
        const mediaCount = visibleRoot.querySelectorAll('svg, canvas, img, .leaflet-container').length;
        blank = rect.height < 24 || (textLen === 0 && mediaCount === 0);

        for (const btn of Array.from(visibleRoot.querySelectorAll<HTMLElement>('button, [role="button"]'))) {
          if (btn.closest('#runtime-dock') || btn.closest('[hidden]')) continue;
          const style = getComputedStyle(btn);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
          const bRect = btn.getBoundingClientRect();
          if (bRect.width >= 16 && bRect.height >= 16) {
            hasVisibleButton = true;
            break;
          }
        }
      }

      const collapsedMaps: Array<{ width: number; height: number }> = [];
      for (const mapEl of Array.from(document.querySelectorAll<HTMLElement>('.leaflet-container'))) {
        if (mapEl.closest('[hidden]')) continue;
        const style = getComputedStyle(mapEl);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        const mRect = mapEl.getBoundingClientRect();
        if (mRect.width < 80 || mRect.height < 80) {
          collapsedMaps.push({ width: Math.round(mRect.width), height: Math.round(mRect.height) });
        }
      }

      const scrollWidth = Math.round(document.documentElement.scrollWidth);
      const innerWidth = Math.round(window.innerWidth);
      const mobileOverflowPx = checkOverflow ? Math.max(0, scrollWidth - innerWidth) : 0;

      return {
        blank,
        ...(rawRuntimeError ? { runtimeError: rawRuntimeError } : {}),
        collapsedMaps,
        mobileOverflowPx,
        scrollWidth,
        innerWidth,
        hasVisibleButton,
      };
    },
    { checkOverflow: Boolean(options.checkMobileOverflow), allowWelcome: Boolean(options.allowWelcome) },
  );
}

async function waitForAppSettled(page: Page, settleMs = 550): Promise<void> {
  await page
    .waitForFunction(
      () => {
        if (document.getElementById('runtime-dot')?.dataset.state === 'error') return true;
        if (document.getElementById('runtime-welcome-status')?.dataset.tone === 'error') return true;
        const app = document.getElementById('app');
        if (app && !app.hidden && (app.children.length > 0 || (app.textContent?.trim().length ?? 0) > 0)) return true;
        const welcome = document.getElementById('runtime-welcome');
        if (welcome && !welcome.hidden && (welcome.textContent?.trim().length ?? 0) > 0) return true;
        return false;
      },
      { timeout: 15_000 },
    )
    .catch(() => {});
  await page.waitForTimeout(settleMs);
}

export async function captureAppPreviewsWithReport(
  distDir: string,
  options?: {
    manifest?: PersonalAppManifest;
    requireWalletUi?: boolean;
    verificationChecks?: readonly AppRuntimeCheck[];
    timeoutMs?: number;
    maxScreenshots?: number;
    skipScreenshots?: boolean;
    browser?: Browser;
  },
): Promise<AppPreviewCaptureReport> {
  const verificationChecks = sanitizeAppVerificationChecks(options?.verificationChecks);
  const skipScreenshots = options?.skipScreenshots === true;
  const ownsBrowser = !options?.browser;
  const defaultTimeout = verificationChecks.length > 0 ? 85_000 : DEFAULT_TIMEOUT_MS;
  const timeoutMs = Math.max(100, options?.timeoutMs ?? defaultTimeout);
  const maxScreenshots = Math.max(
    1,
    Math.min(MAX_PREVIEW_SCREENSHOTS, options?.maxScreenshots ?? MAX_PREVIEW_SCREENSHOTS),
  );

  let timedOut = false;
  let server: Server | undefined;
  let browser: Browser | undefined = options?.browser;
  let context: BrowserContext | undefined;
  const shots: AppPreviewScreenshot[] = [];
  const issues: AppRuntimeIssue[] = [];
  let checkResults: AppRuntimeCheckResult[] = [];
  const seenIssueKeys = new Set<string>();
  const addIssue = (issue: AppRuntimeIssue) => {
    const key = `${issue.code}:${issue.message}`;
    if (seenIssueKeys.has(key) || issues.length >= 16) return;
    seenIssueKeys.add(key);
    issues.push(issue);
  };
  const requestTracker: ExternalRequestTracker = {
    countsByUrl: new Map(),
    totalNonTileApiRequests: 0,
  };
  let uncaughtErrorCount = 0;
  let latestUncaughtError: string | undefined;

  const requestedCheckIds = verificationChecks.map(check => check.id);
  const requireMobileView = !skipScreenshots && maxScreenshots >= 2;
  const requireConnectView = options?.requireWalletUi === true;
  let desktopViewCompleted = false;
  let mobileViewCompleted = false;
  let connectViewCompleted = false;
  let infrastructureError: { code: string; message: string } | undefined;

  const buildReport = (): AppPreviewCaptureReport => {
    const sanitizedShots = sanitizePreviewScreenshots(shots);
    const requiredViews: Array<{ id: string; completed: boolean }> = [
      { id: 'desktop-overview', completed: desktopViewCompleted },
      ...(requireMobileView ? [{ id: 'mobile-overview', completed: mobileViewCompleted }] : []),
      ...(requireConnectView ? [{ id: 'connect-screen', completed: connectViewCompleted }] : []),
    ];
    const structuralBlocking = issues.filter(item => item.severity === 'error' && item.code !== 'INTENT_CHECK_FAILED');
    const executedCheckIds = checkResults.map(item => item.id);
    const passedCheckIds = checkResults.filter(item => item.passed).map(item => item.id);
    const failedChecks = checkResults
      .filter(item => !item.passed)
      .map(item => ({
        id: item.id,
        kind: item.failureKind ?? 'assertion_failed',
        summary: (item.detail ?? 'Verification check failed.').replace(/\s+/g, ' ').trim().slice(0, 240),
      }));
    const allRequiredViewsCompleted = requiredViews.every(view => view.completed);
    const allRequestedChecksExecuted =
      requestedCheckIds.length === 0 || executedCheckIds.length >= requestedCheckIds.length;
    const structuralPassed =
      structuralBlocking.length === 0 && allRequiredViewsCompleted && !infrastructureError && !timedOut;

    let resolvedInfra = infrastructureError;
    if (!resolvedInfra && timedOut) {
      resolvedInfra = {
        code: 'APP_VERIFICATION_TIMEOUT',
        message: 'Headless app verification timed out before completing all required checks.',
      };
    } else if (
      !resolvedInfra &&
      structuralBlocking.length === 0 &&
      (!allRequiredViewsCompleted || !allRequestedChecksExecuted)
    ) {
      const missing = requiredViews.filter(view => !view.completed).map(view => view.id);
      resolvedInfra = {
        code: 'APP_VERIFIER_UNAVAILABLE',
        message: missing.length
          ? `Headless app verification did not complete required views (${missing.join(', ')}).`
          : `Headless app verification completed ${executedCheckIds.length} of ${requestedCheckIds.length} requested workflow checks.`,
      };
    }

    let status: AppVerificationSummary['status'];
    if (resolvedInfra) {
      status = 'unavailable';
    } else if (structuralBlocking.length > 0) {
      status = 'failed';
    } else if (failedChecks.length === 0) {
      status = 'verified';
    } else if (failedChecks.every(check => check.kind === 'target_not_found')) {
      status = 'workflow_unverified';
    } else {
      status = 'failed';
    }

    return {
      previews: sanitizedShots,
      issues,
      checks: checkResults,
      timedOut,
      verification: {
        status,
        structuralPassed,
        requiredViews,
        requestedCheckIds,
        executedCheckIds,
        passedCheckIds,
        failedChecks,
        timedOut,
        ...(resolvedInfra ? { infrastructureError: resolvedInfra } : {}),
      },
    };
  };

  let demoDisplayTokens: string[] = [];
  let demoRecordCount = 0;
  try {
    const parsedFixtures: unknown = JSON.parse(await readFile(join(distDir, 'fixtures.json'), 'utf8'));
    const extracted = extractFixtureDisplayTokens(parsedFixtures);
    demoDisplayTokens = extracted.tokens;
    demoRecordCount = extracted.recordCount;
  } catch {
    // Missing or unreadable fixtures.json simply skips automatic demo-data grounding checks.
  }

  const timer = setTimeout(() => {
    timedOut = true;
    if (ownsBrowser && browser) {
      void forceCloseBrowser(browser, 2_000);
    } else if (context) {
      void closeWithTimeout(() => context!.close(), 2_000);
    }
  }, timeoutMs);
  timer.unref?.();

  try {
    const started = await startDistServer(distDir);
    server = started.server;

    if (!browser) {
      const executablePath = resolveChromiumExecutable();
      const launchStarted = Date.now();
      const launchBrowser = () => {
        const remaining = Math.max(5_000, timeoutMs - (Date.now() - launchStarted));
        return chromium.launch({
          headless: true,
          timeout: Math.min(45_000, remaining),
          ...(executablePath ? { executablePath } : {}),
          args: CHROMIUM_ARGS,
        });
      };
      try {
        browser = await launchBrowser();
      } catch (launchError) {
        const launchMsg = launchError instanceof Error ? launchError.message : String(launchError);
        const remaining = timeoutMs - (Date.now() - launchStarted);
        if (!timedOut && /Timeout \d+ms exceeded/i.test(launchMsg) && remaining >= 15_000) {
          browser = await launchBrowser();
        } else {
          throw launchError;
        }
      }
    }
    if (timedOut) return buildReport();

    const seenHashes = new Set<string>();
    let totalBytes = 0;

    const takeShot = async (
      page: Page,
      id: string,
      caption: string,
      viewport: 'desktop' | 'mobile',
      dims: { width: number; height: number },
      shotOptions?: { allowDuplicate?: boolean },
    ): Promise<boolean> => {
      if (timedOut || shots.length >= maxScreenshots) return false;
      try {
        let buf = await page.screenshot({ type: 'jpeg', quality: 78 });
        if (buf.byteLength > MAX_PREVIEW_BYTES_EACH) {
          buf = await page.screenshot({ type: 'jpeg', quality: 60 });
        }
        if (buf.byteLength === 0 || buf.byteLength > MAX_PREVIEW_BYTES_EACH) return false;
        if (totalBytes + buf.byteLength > MAX_PREVIEW_BYTES_TOTAL) return false;

        const digest = createHash('sha256').update(buf).digest('hex');
        if (!shotOptions?.allowDuplicate && seenHashes.has(digest)) return false;

        seenHashes.add(digest);
        totalBytes += buf.byteLength;
        shots.push({
          id,
          caption,
          width: dims.width,
          height: dims.height,
          viewport,
          mimeType: 'image/jpeg',
          data: buf.toString('base64'),
        });
        return true;
      } catch {
        return false;
      }
    };

    // Use a single browser context & page (resizing viewport for mobile) to avoid
    // paying a second cold service-worker registration + bundle mount in CI/containers.
    context = await browser.newContext({
      viewport: DESKTOP_VIEWPORT,
      deviceScaleFactor: 1,
      ignoreHTTPSErrors: false,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', err => {
      const msg = (err?.message || String(err)).replace(/\s+/g, ' ').trim().slice(0, 400);
      if (msg) {
        uncaughtErrorCount += 1;
        latestUncaughtError = msg;
        addIssue({
          severity: 'error',
          code: 'PAGE_ERROR',
          message: `Uncaught runtime exception: ${msg}`,
        });
      }
    });
    page.on('console', msg => {
      if (msg.type() !== 'error') return;
      const text = msg.text().replace(/\s+/g, ' ').trim().slice(0, 400);
      if (!text || !FATAL_CONSOLE_ERROR_PATTERN.test(text)) return;
      uncaughtErrorCount += 1;
      latestUncaughtError = text;
      addIssue({
        severity: 'error',
        code: 'CONSOLE_ERROR',
        message: `Console error during render: ${text}`,
      });
    });
    await attachOfflineRoutes(context, started.baseUrl, requestTracker);

    await page.goto(`${started.baseUrl}/?demo=1`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    await waitForAppSettled(page, skipScreenshots ? 150 : 600);
    if (timedOut) return buildReport();

    const renderedWorkspaceTexts: string[] = [];
    const inspectMapMarkers = async (viewLabel: string) => {
      const snap = await collectWorkspaceSnapshot(page).catch(() => undefined);
      if (!snap) return;
      if (snap.text) renderedWorkspaceTexts.push(snap.text);
      if (snap.nonCollapsedMaps > 0 && snap.markerCount === 0 && demoRecordCount > 0 && !timedOut) {
        await page.waitForTimeout(650);
        const retrySnap = await collectWorkspaceSnapshot(page).catch(() => undefined);
        if (retrySnap?.text) renderedWorkspaceTexts.push(retrySnap.text);
        if (retrySnap && retrySnap.nonCollapsedMaps > 0 && retrySnap.markerCount === 0) {
          addIssue({
            severity: 'error',
            code: 'EMPTY_MAP',
            message: `Leaflet map on ${viewLabel} rendered 0 markers or overlay features despite ${demoRecordCount} demo record(s). Plot saved coordinates (or offline-safe geocoded pins) onto the Leaflet map using L.divIcon or L.circleMarker and verify [lat, lng] coordinate order.`,
          });
        }
      }
    };

    const desktopHealth = await inspectDomHealth(page).catch(() => undefined);
    if (desktopHealth?.runtimeError) {
      addIssue({
        severity: 'error',
        code: 'PAGE_ERROR',
        message: `Uncaught runtime error during render: ${desktopHealth.runtimeError}`,
      });
    } else if (desktopHealth?.blank) {
      addIssue({
        severity: 'error',
        code: 'BLANK_RENDER',
        message:
          'App rendered blank in desktop demo mode (/?demo=1). Ensure your default export mounts visible workspace content when wallet.demo is true.',
      });
    }
    for (const collapsed of desktopHealth?.collapsedMaps ?? []) {
      addIssue({
        severity: 'error',
        code: 'COLLAPSED_MAP',
        message: `Leaflet map container (.leaflet-container) rendered with collapsed dimensions (${collapsed.width}x${collapsed.height}px) on desktop overview. Give the map container an explicit non-zero height (e.g. min-height: 420px; height: 100%) and call map.invalidateSize().`,
      });
    }
    if (!desktopHealth?.runtimeError && !desktopHealth?.blank) {
      await inspectMapMarkers('desktop overview');
    }

    // 1. Desktop overview (sample data).
    if (skipScreenshots) {
      if (desktopHealth) desktopViewCompleted = true;
    } else {
      const desktopCaptured = await takeShot(
        page,
        'desktop-overview',
        'Desktop · Overview (sample data)',
        'desktop',
        DESKTOP_VIEWPORT,
      );
      if (desktopCaptured && desktopHealth) desktopViewCompleted = true;
    }

    // 2. Mobile responsive overview (390x844, same loaded page — instant media-query + ResizeObserver layout).
    if (!skipScreenshots && shots.length < maxScreenshots && !timedOut) {
      await page.setViewportSize(MOBILE_VIEWPORT).catch(() => {});
      await page.waitForTimeout(300);
      const mobileHealth = await inspectDomHealth(page, { checkMobileOverflow: true }).catch(() => undefined);
      if (mobileHealth?.runtimeError) {
        addIssue({
          severity: 'error',
          code: 'PAGE_ERROR',
          message: `Uncaught runtime error during mobile render: ${mobileHealth.runtimeError}`,
        });
      }
      if (mobileHealth && mobileHealth.mobileOverflowPx > MOBILE_OVERFLOW_TOLERANCE_PX) {
        addIssue({
          severity: 'error',
          code: 'MOBILE_OVERFLOW',
          message: `Mobile layout (${MOBILE_VIEWPORT.width}x${MOBILE_VIEWPORT.height}) overflows horizontally by ${mobileHealth.mobileOverflowPx}px (scrollWidth ${mobileHealth.scrollWidth}px vs viewport ${mobileHealth.innerWidth}px). Collapse multi-column layouts below 768px and set min-width: 0 on flex/grid children.`,
        });
      }
      const mobileCaptured = await takeShot(
        page,
        'mobile-overview',
        'Mobile · Overview (sample data)',
        'mobile',
        MOBILE_VIEWPORT,
      );
      if (mobileCaptured && mobileHealth) mobileViewCompleted = true;
      await page.setViewportSize(DESKTOP_VIEWPORT).catch(() => {});
      await page.waitForTimeout(250);
    }

    // 3. Interactive secondary tabs/views on desktop (up to 2).
    const seenLabels = new Set<string>();
    let interactiveCaptured = 0;
    const maxInteractive = skipScreenshots ? 0 : Math.min(2, Math.max(0, maxScreenshots - shots.length));
    for (
      let step = 0;
      step < 3 && interactiveCaptured < maxInteractive && shots.length < maxScreenshots && !timedOut;
      step++
    ) {
      const candidates = await findSafeViewCandidates(page, seenLabels).catch(() => []);
      const next = candidates[0];
      if (!next) break;
      seenLabels.add(next.label.toLowerCase());
      await page.mouse.click(next.x, next.y).catch(() => {});
      await page.waitForTimeout(450);
      const tabHealth = await inspectDomHealth(page).catch(() => undefined);
      if (tabHealth?.runtimeError) {
        addIssue({
          severity: 'error',
          code: 'PAGE_ERROR',
          message: `Uncaught runtime error after switching to "${next.label}": ${tabHealth.runtimeError}`,
        });
      }
      for (const collapsed of tabHealth?.collapsedMaps ?? []) {
        addIssue({
          severity: 'error',
          code: 'COLLAPSED_MAP',
          message: `Leaflet map container (.leaflet-container) rendered with collapsed dimensions (${collapsed.width}x${collapsed.height}px) after switching to "${next.label}". Mount the map inside a dedicated child component with an explicit non-zero height and call map.invalidateSize().`,
        });
      }
      if (!tabHealth?.runtimeError && !tabHealth?.blank) {
        await inspectMapMarkers(`"${next.label}" view`);
      }
      const captured = await takeShot(
        page,
        `desktop-${slugId(next.label, `view-${step + 1}`)}`,
        `Desktop · ${next.label} (sample data)`,
        'desktop',
        DESKTOP_VIEWPORT,
      );
      if (captured) interactiveCaptured += 1;
    }

    // Automatic sample-data grounding: confirm at least one real fixture value rendered across overview or secondary tabs.
    const hasCrashOrBlank = issues.some(item => item.code === 'PAGE_ERROR' || item.code === 'BLANK_RENDER');
    if (!hasCrashOrBlank && !timedOut && demoDisplayTokens.length > 0 && renderedWorkspaceTexts.length > 0) {
      const corpusLower = renderedWorkspaceTexts.join(' ').toLowerCase();
      const matchedAnyFixture = demoDisplayTokens.some(token => corpusLower.includes(token.toLowerCase()));
      if (!matchedAnyFixture) {
        addIssue({
          severity: 'error',
          code: 'MISSING_DEMO_DATA',
          message: `App did not render any sample records from demo fixtures (expected at least one of: ${demoDisplayTokens
            .slice(0, 4)
            .map(t => `"${t}"`)
            .join(
              ', ',
            )}) on desktop overview or secondary views. Ensure useRecords()/useChildRecords() results display immediately on first load without hidden default date/status filters or mismatched schema field names.`,
        });
      }
    }

    // Check for runaway repeated external fetches (e.g. infinite geocoding useEffect retry loop).
    for (const [urlKey, count] of requestTracker.countsByUrl.entries()) {
      if (count >= RUNAWAY_SAME_URL_THRESHOLD) {
        addIssue({
          severity: 'error',
          code: 'RUNAWAY_FETCH_LOOP',
          message: `Runaway network loop detected: ${urlKey} was requested ${count} times during demo preview. Guard auto-fetch/geocoding effects with an attemptedRef = useRef<Set<string>>(new Set()), remove busy/failed state from useEffect dependencies, and never auto-retry failed requests.`,
        });
      }
    }
    if (requestTracker.totalNonTileApiRequests >= RUNAWAY_TOTAL_API_THRESHOLD) {
      addIssue({
        severity: 'error',
        code: 'RUNAWAY_FETCH_LOOP',
        message: `Runaway API request storm detected: ${requestTracker.totalNonTileApiRequests} external non-tile requests were issued during a single demo preview. Deduplicate queries, guard effects with a useRef Set, and pace batch requests.`,
      });
    }

    // 4. Desktop dark mode overview (sample data). Always return to overview if secondary
    // tabs were clicked, and allow duplicate pixels so apps that forgot dark mode still get captured.
    if (!skipScreenshots && shots.length < maxScreenshots && !timedOut) {
      await page.emulateMedia({ colorScheme: 'dark' }).catch(() => {});
      if (interactiveCaptured > 0) {
        await page
          .goto(`${started.baseUrl}/?demo=1`, { waitUntil: 'domcontentloaded', timeout: 15_000 })
          .catch(() => {});
        await waitForAppSettled(page, 450);
      }
      await page
        .evaluate(() => {
          document.documentElement.dataset.theme = 'dark';
        })
        .catch(() => {});
      await page.waitForTimeout(300);
      await takeShot(page, 'desktop-dark', 'Desktop · Dark mode (sample data)', 'desktop', DESKTOP_VIEWPORT, {
        allowDuplicate: true,
      });
    }

    // 5. Connect / Welcome splash screen (always checked when requireWalletUi is enabled).
    if (((!skipScreenshots && shots.length < maxScreenshots) || requireConnectView) && !timedOut) {
      try {
        if (!skipScreenshots) {
          await page.emulateMedia({ colorScheme: 'light' }).catch(() => {});
          await page
            .evaluate(() => {
              document.documentElement.dataset.theme = 'light';
            })
            .catch(() => {});
        }
        await page.goto(`${started.baseUrl}/?demo=1&splash=1`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
        await waitForAppSettled(page, skipScreenshots ? 150 : 450);
        if (!timedOut) {
          if (options?.requireWalletUi) {
            const splashHealth = await inspectDomHealth(page, { allowWelcome: true }).catch(() => undefined);
            if (splashHealth?.runtimeError) {
              addIssue({
                severity: 'error',
                code: 'PAGE_ERROR',
                message: `Uncaught runtime error on connect screen: ${splashHealth.runtimeError}`,
              });
            } else if (splashHealth && (splashHealth.blank || !splashHealth.hasVisibleButton)) {
              addIssue({
                severity: 'error',
                code: 'BROKEN_SPLASH',
                message:
                  'Disconnected connect screen (/?demo=1&splash=1) rendered without a visible Connect button. Render an app-themed splash screen with a visible button calling wallet.connect() when !wallet.connected && !wallet.demo.',
              });
            }
            if (splashHealth) connectViewCompleted = true;
          }
          if (!skipScreenshots && shots.length < maxScreenshots) {
            await takeShot(page, 'connect-screen', 'Connect screen', 'desktop', DESKTOP_VIEWPORT);
          }
        }
      } catch (error) {
        const isTimeoutErr =
          timedOut ||
          (error instanceof Error && (error.name === 'TimeoutError' || /timeout \d+ms exceeded/i.test(error.message)));
        if (isTimeoutErr) timedOut = true;
        if (requireConnectView || isTimeoutErr) {
          const msg = error instanceof Error ? error.message.split('\n')[0] : 'Connect screen verification failed.';
          infrastructureError ??= {
            code: timedOut ? 'APP_VERIFICATION_TIMEOUT' : 'APP_VERIFIER_UNAVAILABLE',
            message: `Connect screen verification failed: ${msg.slice(0, 180)}`,
          };
        }
      }
    }

    // 6. App-specific declarative intent checks (run after clean preview screenshots so write checks stay isolated).
    if (verificationChecks.length > 0 && !timedOut && !hasCrashOrBlank) {
      await page.emulateMedia({ colorScheme: 'light' }).catch(() => {});
      await page.setViewportSize(DESKTOP_VIEWPORT).catch(() => {});
      checkResults = await runAppIntentChecks(page, started.baseUrl, verificationChecks, {
        isTimedOut: () => timedOut,
        waitForSettled: waitForAppSettled,
        getUncaughtErrorCount: () => uncaughtErrorCount,
        getLatestUncaughtError: () => latestUncaughtError,
      });
      for (const result of checkResults) {
        if (!result.passed) {
          addIssue({
            severity: 'error',
            code: 'INTENT_CHECK_FAILED',
            message: `Intent check "${result.id}" (${result.description}) failed: ${result.detail ?? 'assertion failed'}`,
          });
        }
      }
    }

    return buildReport();
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message.split('\n')[0] : String(error);
    const isTimeoutErr =
      timedOut ||
      (error instanceof Error && (error.name === 'TimeoutError' || /timeout \d+ms exceeded/i.test(error.message)));
    if (isTimeoutErr) timedOut = true;
    infrastructureError ??= {
      code: timedOut ? 'APP_VERIFICATION_TIMEOUT' : 'APP_VERIFIER_UNAVAILABLE',
      message: `Headless app verifier failed: ${rawMsg.replace(/\s+/g, ' ').trim().slice(0, 200)}`,
    };
    return buildReport();
  } finally {
    clearTimeout(timer);
    if (context) {
      await closeWithTimeout(() => context!.close(), 5_000);
    }
    if (ownsBrowser && browser) {
      await forceCloseBrowser(browser, 5_000);
    }
    if (server) {
      await closeWithTimeout(
        () =>
          new Promise<void>(resolveClose => {
            try {
              server!.close(() => resolveClose());
            } catch {
              resolveClose();
            }
            server!.closeIdleConnections?.();
            server!.closeAllConnections?.();
            server!.unref();
          }),
        2_000,
      );
    }
  }
}
