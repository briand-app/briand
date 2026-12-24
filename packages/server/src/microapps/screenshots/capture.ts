import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { join } from 'node:path';
import type { AppPreviewScreenshot } from '@briand/shared/app-artifacts';
import { isRecord } from '@briand/shared/record-schema';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import {
  attachOfflineRoutes,
  closeDistServer,
  closeWithTimeout,
  type ExternalRequestTracker,
  forceCloseBrowser,
  launchHeadlessChromium,
  startDistServer,
  waitForAppSettled,
} from './browser.js';
import {
  type AppPreviewCaptureReport,
  type AppRuntimeIssue,
  buildCaptureReport,
  DEFAULT_TIMEOUT_MS,
  DESKTOP_VIEWPORT,
  FATAL_CONSOLE_ERROR_PATTERN,
  MAX_PREVIEW_BYTES_EACH,
  MAX_PREVIEW_BYTES_TOTAL,
  MAX_PREVIEW_SCREENSHOTS,
  MOBILE_OVERFLOW_TOLERANCE_PX,
  MOBILE_VIEWPORT,
  RUNAWAY_SAME_URL_THRESHOLD,
  RUNAWAY_TOTAL_API_THRESHOLD,
} from './index.js';

const DISPLAY_FIELD_KEYS = new Set(
  'title name headline label symbol displayName fullName firstName lastName venue location placeName summary merchant category company author city topic'.split(
    ' ',
  ),
);
const SKIP_TOKEN_PATTERNS = [
  /^\d{4}-\d{2}-\d{2}/,
  /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i,
  /^https?:\/\//i,
  /^did:/i,
  /^-?\d+(?:\.\d+)?$/,
];
const SAFE_VIEW_BUTTON_PATTERN =
  /\b(view|map|list|calendar|board|chart|timeline|stats|grid|summary|route|day|schedule|analytics)\b/i;
const MUTATING_BUTTON_PATTERN =
  /\b(delete|remove|reset|clear|disconnect|logout|sign\s*out|cancel|close|submit|save|create|add|edit|connect)\b/i;

interface WorkspaceSnapshot {
  text: string;
  nonCollapsedMaps: number;
  collapsedMaps: Array<{ width: number; height: number }>;
  markerCount: number;
  blank: boolean;
  runtimeError?: string;
  mobileOverflowPx: number;
  scrollWidth: number;
  innerWidth: number;
  hasVisibleButton: boolean;
}

function isUsableDisplayToken(raw: string): boolean {
  const value = raw.replace(/\s+/g, ' ').trim();
  return value.length >= 2 && value.length <= 80 && !SKIP_TOKEN_PATTERNS.some(pattern => pattern.test(value));
}

function collectDisplayTokensFromObject(obj: Record<string, unknown>, out: Set<string>, depth = 0): void {
  if (depth > 2 || out.size >= 40) return;
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'string') {
      if (!DISPLAY_FIELD_KEYS.has(key) || !isUsableDisplayToken(value)) continue;
      const clean = value.replace(/\s+/g, ' ').trim();
      out.add(clean);
      const commaIdx = clean.indexOf(',');
      if (commaIdx >= 3) {
        const lead = clean.slice(0, commaIdx).trim();
        if (isUsableDisplayToken(lead)) out.add(lead);
      }
    } else if (isRecord(value)) {
      collectDisplayTokensFromObject(value, out, depth + 1);
    }
  }
}

export function extractFixtureDisplayTokens(fixturesObj: unknown): { tokens: string[]; recordCount: number } {
  if (!isRecord(fixturesObj)) return { tokens: [], recordCount: 0 };
  const tokens = new Set<string>();
  let recordCount = 0;
  for (const rows of Object.values(fixturesObj)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!isRecord(row)) continue;
      recordCount += 1;
      if (isRecord(row.data)) collectDisplayTokensFromObject(row.data, tokens, 0);
    }
  }
  return { tokens: [...tokens], recordCount };
}

async function collectWorkspaceSnapshot(
  page: Page,
  options: { checkMobileOverflow?: boolean; allowWelcome?: boolean } = {},
): Promise<WorkspaceSnapshot> {
  return page.evaluate(
    ({ checkOverflow, allowWelcome }) => {
      const isRuntimeError =
        document.getElementById('runtime-dot')?.dataset.state === 'error' ||
        document.getElementById('runtime-welcome-status')?.dataset.tone === 'error';
      const runtimeError = isRuntimeError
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
      const textParts: string[] = [];
      let blank = true;
      let hasVisibleButton = false;

      if (visibleRoot) {
        const rootRect = visibleRoot.getBoundingClientRect();
        const baseText = (visibleRoot.innerText || visibleRoot.textContent || '').replace(/\s+/g, ' ').trim();
        blank =
          rootRect.height < 24 ||
          (baseText.length === 0 && visibleRoot.querySelectorAll('svg, canvas, img, .leaflet-container').length === 0);
        if (baseText) textParts.push(baseText);

        for (const btn of Array.from(visibleRoot.querySelectorAll<HTMLElement>('button, [role="button"]'))) {
          if (btn.closest('#runtime-dock, [hidden]')) continue;
          const style = getComputedStyle(btn);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
          const bRect = btn.getBoundingClientRect();
          if (bRect.width >= 16 && bRect.height >= 16) {
            hasVisibleButton = true;
            break;
          }
        }
        for (const el of Array.from(visibleRoot.querySelectorAll<HTMLElement>('[aria-label], [title]'))) {
          if (el.closest('#runtime-dock, [hidden]')) continue;
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          for (const attr of ['aria-label', 'title'] as const) {
            const val = el.getAttribute(attr);
            if (val) textParts.push(val);
          }
        }
      }

      let nonCollapsedMaps = 0;
      let markerCount = 0;
      const collapsedMaps: Array<{ width: number; height: number }> = [];
      for (const mapEl of Array.from(document.querySelectorAll<HTMLElement>('.leaflet-container'))) {
        if (mapEl.closest('[hidden]')) continue;
        const style = getComputedStyle(mapEl);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        const rect = mapEl.getBoundingClientRect();
        if (rect.width >= 80 && rect.height >= 80) {
          nonCollapsedMaps += 1;
          markerCount += mapEl.querySelectorAll(
            '.leaflet-marker-pane > *, .leaflet-overlay-pane path, .leaflet-overlay-pane circle, .leaflet-overlay-pane rect, .leaflet-overlay-pane polygon, .leaflet-overlay-pane .leaflet-interactive, .leaflet-overlay-pane canvas',
          ).length;
        } else {
          collapsedMaps.push({ width: Math.round(rect.width), height: Math.round(rect.height) });
        }
      }

      const scrollWidth = Math.round(document.documentElement.scrollWidth);
      const innerWidth = Math.round(window.innerWidth);
      return {
        text: textParts.join(' ').replace(/\s+/g, ' ').trim(),
        nonCollapsedMaps,
        collapsedMaps,
        markerCount,
        blank,
        ...(runtimeError ? { runtimeError } : {}),
        mobileOverflowPx: checkOverflow ? Math.max(0, scrollWidth - innerWidth) : 0,
        scrollWidth,
        innerWidth,
        hasVisibleButton,
      };
    },
    { checkOverflow: Boolean(options.checkMobileOverflow), allowWelcome: Boolean(options.allowWelcome) },
  );
}

const isPlaywrightTimeoutError = (error: unknown): boolean =>
  error instanceof Error && (error.name === 'TimeoutError' || /timeout \d+ms exceeded/i.test(error.message));

async function findSafeViewCandidates(page: Page, seenLabels: Set<string>) {
  const candidates = await page.evaluate(() => {
    const results: Array<{ label: string; x: number; y: number; priority: number }> = [];
    const seen = new Set<HTMLElement>();
    for (const el of Array.from(
      document.querySelectorAll<HTMLElement>('[role="tab"], nav button, header button, [aria-pressed], button'),
    )) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (
        (el as HTMLButtonElement).disabled ||
        el.getAttribute('aria-disabled') === 'true' ||
        el.getAttribute('aria-selected') === 'true' ||
        el.getAttribute('aria-pressed') === 'true' ||
        el.closest('[hidden], .leaflet-control-container, #runtime-dock')
      ) {
        continue;
      }
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      const rect = el.getBoundingClientRect();
      if (
        rect.width < 12 ||
        rect.height < 12 ||
        rect.bottom <= 0 ||
        rect.right <= 0 ||
        rect.top >= window.innerHeight ||
        rect.left >= window.innerWidth
      ) {
        continue;
      }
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

  const filtered: Array<{ label: string; x: number; y: number }> = [];
  candidates.sort((a, b) => a.priority - b.priority);
  for (const item of candidates) {
    if (MUTATING_BUTTON_PATTERN.test(item.label) || (item.priority === 1 && !SAFE_VIEW_BUTTON_PATTERN.test(item.label)))
      continue;
    const norm = item.label.toLowerCase();
    if (seenLabels.has(norm) || filtered.some(existing => existing.label.toLowerCase() === norm)) continue;
    filtered.push({ label: item.label, x: item.x, y: item.y });
    if (filtered.length >= 4) break;
  }
  return filtered;
}

const slugId = (label: string, fallback: string): string =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || fallback;

export function createScreenshotCollector(options: {
  shots: AppPreviewScreenshot[];
  maxScreenshots: number;
  isTimedOut: () => boolean;
}) {
  const seenHashes = new Set<string>();
  let totalBytes = 0;

  return async function takeShot(
    page: Page,
    id: string,
    caption: string,
    viewport: 'desktop' | 'mobile',
    dims: { width: number; height: number },
    shotOptions?: { allowDuplicate?: boolean },
  ): Promise<boolean> {
    if (options.isTimedOut() || options.shots.length >= options.maxScreenshots) return false;
    try {
      let buf = await page.screenshot({ type: 'jpeg', quality: 78 });
      for (const quality of [60, 40, 25]) {
        if (buf.byteLength <= MAX_PREVIEW_BYTES_EACH) break;
        if (options.isTimedOut()) return false;
        buf = await page.screenshot({ type: 'jpeg', quality });
      }
      if (
        buf.byteLength === 0 ||
        buf.byteLength > MAX_PREVIEW_BYTES_EACH ||
        totalBytes + buf.byteLength > MAX_PREVIEW_BYTES_TOTAL
      ) {
        return false;
      }
      const digest = createHash('sha256').update(buf).digest('hex');
      if (!shotOptions?.allowDuplicate && seenHashes.has(digest)) return false;
      seenHashes.add(digest);
      totalBytes += buf.byteLength;
      options.shots.push({
        id: id.trim().slice(0, 64),
        caption: caption.trim().slice(0, 120),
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
}

async function recordSnapshotIssues(
  page: Page,
  snap: WorkspaceSnapshot | undefined,
  view: {
    label: string;
    errorContext: string;
    checkBlank?: boolean;
    checkMaps?: boolean;
    checkMobileOverflow?: boolean;
    checkSplash?: boolean;
  },
  ctx: {
    demoRecordCount: number;
    renderedWorkspaceTexts: string[];
    isTimedOut: () => boolean;
    addIssue: (issue: AppRuntimeIssue) => void;
  },
): Promise<void> {
  if (!snap) return;
  if (snap.runtimeError) {
    ctx.addIssue({
      severity: 'error',
      code: 'PAGE_ERROR',
      message: `Uncaught runtime error ${view.errorContext}: ${snap.runtimeError}`,
    });
  } else if (view.checkBlank && snap.blank) {
    ctx.addIssue({
      severity: 'error',
      code: 'BLANK_RENDER',
      message:
        'App rendered blank in desktop demo mode (/?demo=1). Ensure your default export mounts visible workspace content when connection.isConnected is true (useEnboxConnection() is connected in demo mode).',
    });
  } else if (view.checkSplash && (snap.blank || !snap.hasVisibleButton)) {
    ctx.addIssue({
      severity: 'error',
      code: 'BROKEN_SPLASH',
      message:
        'Disconnected connect screen (/?demo=1&splash=1) rendered without a visible Connect button. Render an app-themed splash screen with a visible button calling connection.connect() when !connection.isConnected (from useEnboxConnection()).',
    });
  }

  if (view.checkMobileOverflow && snap.mobileOverflowPx > MOBILE_OVERFLOW_TOLERANCE_PX) {
    ctx.addIssue({
      severity: 'error',
      code: 'MOBILE_OVERFLOW',
      message: `Mobile layout (${MOBILE_VIEWPORT.width}x${MOBILE_VIEWPORT.height}) overflows horizontally by ${snap.mobileOverflowPx}px (scrollWidth ${snap.scrollWidth}px vs viewport ${snap.innerWidth}px). Collapse multi-column layouts below 768px and set min-width: 0 on flex/grid children.`,
    });
  }

  if (!view.checkMaps) return;
  for (const collapsed of snap.collapsedMaps) {
    ctx.addIssue({
      severity: 'error',
      code: 'COLLAPSED_MAP',
      message: `Leaflet map container (.leaflet-container) rendered with collapsed dimensions (${collapsed.width}x${collapsed.height}px) on ${view.label}. Give the map container an explicit non-zero height (e.g. min-height: 420px; height: 100%) and call map.invalidateSize().`,
    });
  }
  if (snap.runtimeError || snap.blank) return;
  if (snap.text) ctx.renderedWorkspaceTexts.push(snap.text);
  if (snap.nonCollapsedMaps > 0 && snap.markerCount === 0 && ctx.demoRecordCount > 0 && !ctx.isTimedOut()) {
    await page.waitForTimeout(650);
    const retrySnap = await collectWorkspaceSnapshot(page).catch(() => undefined);
    if (retrySnap?.text) ctx.renderedWorkspaceTexts.push(retrySnap.text);
    if (retrySnap && retrySnap.nonCollapsedMaps > 0 && retrySnap.markerCount === 0) {
      ctx.addIssue({
        severity: 'error',
        code: 'EMPTY_MAP',
        message: `Leaflet map on ${view.label} rendered 0 markers or overlay features despite ${ctx.demoRecordCount} demo record(s). Plot saved coordinates (or offline-safe geocoded pins) onto the Leaflet map using L.divIcon or L.circleMarker and verify [lat, lng] coordinate order.`,
      });
    }
  }
}

export async function captureAppPreviewsWithReport(
  distDir: string,
  options?: {
    requireWalletUi?: boolean;
    timeoutMs?: number;
    maxScreenshots?: number;
    skipScreenshots?: boolean;
    browser?: Browser;
  },
): Promise<AppPreviewCaptureReport> {
  const skipScreenshots = options?.skipScreenshots === true;
  const ownsBrowser = !options?.browser;
  const timeoutMs = Math.max(100, options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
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
  const seenIssueKeys = new Set<string>();
  const addIssue = (issue: AppRuntimeIssue) => {
    const key = `${issue.code}:${issue.message}`;
    if (seenIssueKeys.has(key) || issues.length >= 16) return;
    seenIssueKeys.add(key);
    issues.push(issue);
  };
  const requestTracker: ExternalRequestTracker = { countsByUrl: new Map(), totalNonTileApiRequests: 0 };

  const requireMobileView = !skipScreenshots && maxScreenshots >= 2;
  const requireConnectView = options?.requireWalletUi === true;
  let desktopViewCompleted = false;
  let mobileViewCompleted = false;
  let connectViewCompleted = false;
  let infrastructureError: { code: string; message: string } | undefined;

  const buildReport = (): AppPreviewCaptureReport =>
    buildCaptureReport({
      shots,
      issues,
      desktopViewCompleted,
      requireMobileView,
      mobileViewCompleted,
      requireConnectView,
      connectViewCompleted,
      timedOut,
      infrastructureError,
    });

  let demoDisplayTokens: string[] = [];
  let demoRecordCount = 0;
  try {
    ({ tokens: demoDisplayTokens, recordCount: demoRecordCount } = extractFixtureDisplayTokens(
      JSON.parse(await readFile(join(distDir, 'fixtures.json'), 'utf8')),
    ));
  } catch {
    // Missing or unreadable fixtures.json skips automatic demo-data grounding checks.
  }

  const timer = setTimeout(() => {
    timedOut = true;
    if (ownsBrowser && browser) void forceCloseBrowser(browser, 2_000);
    else if (context) void closeWithTimeout(() => context!.close(), 2_000);
  }, timeoutMs);
  timer.unref?.();

  try {
    const started = await startDistServer(distDir);
    server = started.server;
    if (!browser) browser = await launchHeadlessChromium(timeoutMs, () => timedOut);
    if (timedOut) return buildReport();

    const takeShot = createScreenshotCollector({ shots, maxScreenshots, isTimedOut: () => timedOut });
    context = await browser.newContext({ viewport: DESKTOP_VIEWPORT, deviceScaleFactor: 1, ignoreHTTPSErrors: false });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', err => {
      const msg = (err?.message || String(err)).replace(/\s+/g, ' ').trim().slice(0, 400);
      if (msg) addIssue({ severity: 'error', code: 'PAGE_ERROR', message: `Uncaught runtime exception: ${msg}` });
    });
    page.on('console', msg => {
      if (msg.type() !== 'error') return;
      const text = msg.text().replace(/\s+/g, ' ').trim().slice(0, 400);
      if (text && FATAL_CONSOLE_ERROR_PATTERN.test(text)) {
        addIssue({ severity: 'error', code: 'CONSOLE_ERROR', message: `Console error during render: ${text}` });
      }
    });
    await attachOfflineRoutes(context, started.baseUrl, requestTracker);

    const setTheme = async (mode: 'dark' | 'light') => {
      await page.emulateMedia({ colorScheme: mode }).catch(() => {});
      await page
        .evaluate(theme => {
          document.documentElement.dataset.theme = theme;
        }, mode)
        .catch(() => {});
    };

    await page.goto(`${started.baseUrl}/?demo=1`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    await waitForAppSettled(page, skipScreenshots ? 150 : 600);
    if (timedOut) return buildReport();

    const renderedWorkspaceTexts: string[] = [];
    const issueCtx = { demoRecordCount, renderedWorkspaceTexts, isTimedOut: () => timedOut, addIssue };

    // 1. Desktop overview (sample data).
    const desktopHealth = await collectWorkspaceSnapshot(page).catch(() => undefined);
    await recordSnapshotIssues(
      page,
      desktopHealth,
      { label: 'desktop overview', errorContext: 'during render', checkBlank: true, checkMaps: true },
      issueCtx,
    );
    desktopViewCompleted = Boolean(
      desktopHealth &&
        (skipScreenshots ||
          (await takeShot(page, 'desktop-overview', 'Desktop · Overview (sample data)', 'desktop', DESKTOP_VIEWPORT))),
    );

    // 2. Mobile responsive overview (390x844, same loaded page).
    if (!skipScreenshots && shots.length < maxScreenshots && !timedOut) {
      await page.setViewportSize(MOBILE_VIEWPORT).catch(() => {});
      await page.waitForTimeout(300);
      const mobileHealth = await collectWorkspaceSnapshot(page, { checkMobileOverflow: true }).catch(() => undefined);
      await recordSnapshotIssues(
        page,
        mobileHealth,
        { label: 'mobile overview', errorContext: 'during mobile render', checkMobileOverflow: true },
        issueCtx,
      );
      mobileViewCompleted = Boolean(
        mobileHealth &&
          (await takeShot(page, 'mobile-overview', 'Mobile · Overview (sample data)', 'mobile', MOBILE_VIEWPORT)),
      );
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
      const next = (await findSafeViewCandidates(page, seenLabels).catch(() => []))[0];
      if (!next) break;
      seenLabels.add(next.label.toLowerCase());
      await page.mouse.click(next.x, next.y).catch(() => {});
      await page.waitForTimeout(450);
      const tabHealth = await collectWorkspaceSnapshot(page).catch(() => undefined);
      await recordSnapshotIssues(
        page,
        tabHealth,
        { label: `"${next.label}" view`, errorContext: `after switching to "${next.label}"`, checkMaps: true },
        issueCtx,
      );
      if (
        await takeShot(
          page,
          `desktop-${slugId(next.label, `view-${step + 1}`)}`,
          `Desktop · ${next.label} (sample data)`,
          'desktop',
          DESKTOP_VIEWPORT,
        )
      ) {
        interactiveCaptured += 1;
      }
    }

    // Sample-data grounding + runaway external fetch checks.
    const hasCrashOrBlank = issues.some(item => item.code === 'PAGE_ERROR' || item.code === 'BLANK_RENDER');
    if (!hasCrashOrBlank && !timedOut && demoDisplayTokens.length > 0 && renderedWorkspaceTexts.length > 0) {
      const corpusLower = renderedWorkspaceTexts.join(' ').toLowerCase();
      if (!demoDisplayTokens.some(token => corpusLower.includes(token.toLowerCase()))) {
        addIssue({
          severity: 'error',
          code: 'MISSING_DEMO_DATA',
          message: `App did not render any sample records from demo fixtures (expected at least one of: ${demoDisplayTokens
            .slice(0, 4)
            .map(t => `"${t}"`)
            .join(
              ', ',
            )}) on desktop overview or secondary views. Ensure useStore(app.collection(...)) / useStore(app.children(...)) results from useFeature(AppStore) display immediately on first load without hidden default date/status filters or mismatched schema field names.`,
        });
      }
    }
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

    // 4. Desktop dark mode overview (sample data).
    if (!skipScreenshots && shots.length < maxScreenshots && !timedOut) {
      if (interactiveCaptured > 0) {
        await page
          .goto(`${started.baseUrl}/?demo=1`, { waitUntil: 'domcontentloaded', timeout: 15_000 })
          .catch(() => {});
        await waitForAppSettled(page, 450);
      }
      await setTheme('dark');
      await page.waitForTimeout(300);
      await takeShot(page, 'desktop-dark', 'Desktop · Dark mode (sample data)', 'desktop', DESKTOP_VIEWPORT, {
        allowDuplicate: true,
      });
    }

    // 5. Connect / Welcome splash screen (always checked when requireWalletUi is enabled).
    if (((!skipScreenshots && shots.length < maxScreenshots) || requireConnectView) && !timedOut) {
      try {
        if (!skipScreenshots) await setTheme('light');
        await page.goto(`${started.baseUrl}/?demo=1&splash=1`, { waitUntil: 'domcontentloaded', timeout: 15_000 });
        await waitForAppSettled(page, skipScreenshots ? 150 : 450);
        if (!timedOut) {
          if (options?.requireWalletUi) {
            const splashHealth = await collectWorkspaceSnapshot(page, { allowWelcome: true }).catch(() => undefined);
            await recordSnapshotIssues(
              page,
              splashHealth,
              { label: 'connect screen', errorContext: 'on connect screen', checkSplash: true },
              issueCtx,
            );
            if (splashHealth) connectViewCompleted = true;
          }
          if (!skipScreenshots && shots.length < maxScreenshots) {
            await takeShot(page, 'connect-screen', 'Connect screen', 'desktop', DESKTOP_VIEWPORT);
          }
        }
      } catch (error) {
        if (timedOut || isPlaywrightTimeoutError(error)) timedOut = true;
        if (requireConnectView || timedOut) {
          const msg = error instanceof Error ? error.message.split('\n')[0] : 'Connect screen verification failed.';
          infrastructureError ??= {
            code: timedOut ? 'APP_VERIFICATION_TIMEOUT' : 'APP_VERIFIER_UNAVAILABLE',
            message: `Connect screen verification failed: ${msg.slice(0, 180)}`,
          };
        }
      }
    }

    return buildReport();
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message.split('\n')[0] : String(error);
    if (timedOut || isPlaywrightTimeoutError(error)) timedOut = true;
    infrastructureError ??= {
      code: timedOut ? 'APP_VERIFICATION_TIMEOUT' : 'APP_VERIFIER_UNAVAILABLE',
      message: `Headless app verifier failed: ${rawMsg.replace(/\s+/g, ' ').trim().slice(0, 200)}`,
    };
    return buildReport();
  } finally {
    clearTimeout(timer);
    if (context) await closeWithTimeout(() => context!.close(), 5_000);
    if (ownsBrowser && browser) await forceCloseBrowser(browser, 5_000);
    if (server) await closeDistServer(server);
  }
}
