import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { join } from 'node:path';
import type { Browser, BrowserContext } from 'playwright-core';
import {
  sanitizeAppVerificationChecks,
  type AppPreviewScreenshot,
  type AppRuntimeCheck,
  type AppRuntimeCheckResult,
} from '@briand/shared/app-artifacts';
import {
  collectWorkspaceSnapshot,
  extractFixtureDisplayTokens,
  isPlaywrightTimeoutError,
  runAppIntentChecks,
} from '../intent-checks/index.js';
import {
  closeDistServer,
  closeWithTimeout,
  forceCloseBrowser,
  launchHeadlessChromium,
  startDistServer,
  waitForAppSettled,
} from './browser.js';
import { attachOfflineRoutes, type ExternalRequestTracker } from './offline-routes.js';
import {
  buildCaptureReport,
  DEFAULT_TIMEOUT_MS,
  DESKTOP_VIEWPORT,
  FATAL_CONSOLE_ERROR_PATTERN,
  MAX_PREVIEW_SCREENSHOTS,
  MOBILE_OVERFLOW_TOLERANCE_PX,
  MOBILE_VIEWPORT,
  RUNAWAY_SAME_URL_THRESHOLD,
  RUNAWAY_TOTAL_API_THRESHOLD,
  type AppPreviewCaptureReport,
  type AppRuntimeIssue,
} from './report.js';
import { createScreenshotCollector, findSafeViewCandidates, inspectMapMarkers, slugId } from './views.js';

export async function captureAppPreviewsWithReport(
  distDir: string,
  options?: {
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

  const buildReport = (): AppPreviewCaptureReport =>
    buildCaptureReport({
      shots,
      issues,
      checkResults,
      requestedCheckIds,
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
      browser = await launchHeadlessChromium(timeoutMs, () => timedOut);
    }
    if (timedOut) return buildReport();

    const takeShot = createScreenshotCollector({
      shots,
      maxScreenshots,
      isTimedOut: () => timedOut,
    });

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
    const mapCheckOptions = {
      demoRecordCount,
      renderedWorkspaceTexts,
      isTimedOut: () => timedOut,
      addIssue,
    };

    const desktopHealth = await collectWorkspaceSnapshot(page).catch(() => undefined);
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
          'App rendered blank in desktop demo mode (/?demo=1). Ensure your default export mounts visible workspace content when connection.isConnected is true (useEnboxConnection() is connected in demo mode).',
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
      await inspectMapMarkers(page, 'desktop overview', desktopHealth, mapCheckOptions);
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
      const mobileHealth = await collectWorkspaceSnapshot(page, { checkMobileOverflow: true }).catch(() => undefined);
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
      const tabHealth = await collectWorkspaceSnapshot(page).catch(() => undefined);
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
        await inspectMapMarkers(page, `"${next.label}" view`, tabHealth, mapCheckOptions);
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
            )}) on desktop overview or secondary views. Ensure useStore(app.collection(...)) / useStore(app.children(...)) results from useFeature(AppStore) display immediately on first load without hidden default date/status filters or mismatched schema field names.`,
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
            const splashHealth = await collectWorkspaceSnapshot(page, { allowWelcome: true }).catch(() => undefined);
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
                  'Disconnected connect screen (/?demo=1&splash=1) rendered without a visible Connect button. Render an app-themed splash screen with a visible button calling connection.connect() when !connection.isConnected (from useEnboxConnection()).',
              });
            }
            if (splashHealth) connectViewCompleted = true;
          }
          if (!skipScreenshots && shots.length < maxScreenshots) {
            await takeShot(page, 'connect-screen', 'Connect screen', 'desktop', DESKTOP_VIEWPORT);
          }
        }
      } catch (error) {
        const isTimeoutErr = timedOut || isPlaywrightTimeoutError(error);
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
    const isTimeoutErr = timedOut || isPlaywrightTimeoutError(error);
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
      await closeDistServer(server);
    }
  }
}
