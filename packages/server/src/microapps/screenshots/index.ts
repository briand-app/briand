import type { AppPreviewScreenshot, AppVerificationSummary } from '@briand/shared/app-artifacts';
import { isRecord } from '@briand/shared/record-schema';

export { closeWithTimeout } from './browser.js';
export { captureAppPreviewsWithReport } from './capture.js';

export const MAX_PREVIEW_SCREENSHOTS = 6;
export const MAX_PREVIEW_BYTES_EACH = 400_000;
export const MAX_PREVIEW_BYTES_TOTAL = 2_400_000;
export const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;
export const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;
export const DEFAULT_TIMEOUT_MS = 45_000;
export const RUNAWAY_SAME_URL_THRESHOLD = 6;
export const RUNAWAY_TOTAL_API_THRESHOLD = 40;
export const MOBILE_OVERFLOW_TOLERANCE_PX = 48;
export const FATAL_CONSOLE_ERROR_PATTERN =
  /\b(?:maximum update depth exceeded|too many re-renders|invalid hook call|uncaught|typeerror|referenceerror|rangeerror|syntaxerror|securityerror|content security policy|objects are not valid as a react child|map container is already initialized|map container not found)\b/i;

type AppRuntimeIssueCode =
  | 'PAGE_ERROR'
  | 'CONSOLE_ERROR'
  | 'BLANK_RENDER'
  | 'MISSING_DEMO_DATA'
  | 'EMPTY_MAP'
  | 'RUNAWAY_FETCH_LOOP'
  | 'COLLAPSED_MAP'
  | 'MOBILE_OVERFLOW'
  | 'BROKEN_SPLASH';

export interface AppRuntimeIssue {
  severity: 'error' | 'warning';
  code: AppRuntimeIssueCode;
  message: string;
}

export interface AppPreviewCaptureReport {
  previews: AppPreviewScreenshot[];
  issues: AppRuntimeIssue[];
  timedOut: boolean;
  verification: AppVerificationSummary;
}

export function formatRuntimeIssuesForRepair(issues: readonly AppRuntimeIssue[]): string {
  const blocking = issues.filter(item => item.severity === 'error');
  const list = blocking.length ? blocking : issues;
  return [
    'The built app failed headless runtime verification in demo mode. Fix every runtime issue below while preserving working features:',
    ...list.slice(0, 12).map((issue, idx) => `${idx + 1}. [${issue.code}] ${issue.message}`),
  ].join('\n');
}

const isValidDim = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) > 0 && (value as number) <= 4096;

export function sanitizePreviewScreenshots(raw: unknown): AppPreviewScreenshot[] {
  if (!Array.isArray(raw)) return [];
  const kept: AppPreviewScreenshot[] = [];
  let totalBytes = 0;

  for (const item of raw) {
    if (kept.length >= MAX_PREVIEW_SCREENSHOTS) break;
    if (!isRecord(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim().slice(0, 64) : '';
    const caption = typeof item.caption === 'string' ? item.caption.trim().slice(0, 120) : '';
    const viewport = item.viewport === 'desktop' || item.viewport === 'mobile' ? item.viewport : undefined;
    const data = typeof item.data === 'string' ? item.data.trim() : '';
    if (
      !id ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id) ||
      !caption ||
      !isValidDim(item.width) ||
      !isValidDim(item.height) ||
      item.mimeType !== 'image/jpeg' ||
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
      width: item.width,
      height: item.height,
      ...(viewport ? { viewport } : {}),
      mimeType: 'image/jpeg',
      data: decoded.toString('base64'),
    });
  }
  return kept;
}

export function buildCaptureReport(state: {
  shots: readonly AppPreviewScreenshot[];
  issues: AppRuntimeIssue[];
  desktopViewCompleted: boolean;
  requireMobileView: boolean;
  mobileViewCompleted: boolean;
  requireConnectView: boolean;
  connectViewCompleted: boolean;
  timedOut: boolean;
  infrastructureError?: { code: string; message: string };
}): AppPreviewCaptureReport {
  const requiredViews: Array<{ id: string; completed: boolean }> = [
    { id: 'desktop-overview', completed: state.desktopViewCompleted },
    ...(state.requireMobileView ? [{ id: 'mobile-overview', completed: state.mobileViewCompleted }] : []),
    ...(state.requireConnectView ? [{ id: 'connect-screen', completed: state.connectViewCompleted }] : []),
  ];
  const structuralBlocking = state.issues.filter(item => item.severity === 'error');
  const allRequiredViewsCompleted = requiredViews.every(view => view.completed);
  const resolvedInfra =
    state.infrastructureError ??
    (state.timedOut
      ? {
          code: 'APP_VERIFICATION_TIMEOUT',
          message: 'Headless app verification timed out before completing all required checks.',
        }
      : structuralBlocking.length === 0 && !allRequiredViewsCompleted
        ? {
            code: 'APP_VERIFIER_UNAVAILABLE',
            message: `Headless app verification did not complete required views (${requiredViews
              .filter(view => !view.completed)
              .map(view => view.id)
              .join(', ')}).`,
          }
        : undefined);

  return {
    previews: [...state.shots],
    issues: state.issues,
    timedOut: state.timedOut,
    verification: {
      status: resolvedInfra ? 'unavailable' : structuralBlocking.length > 0 ? 'failed' : 'verified',
      structuralPassed:
        structuralBlocking.length === 0 && allRequiredViewsCompleted && !state.infrastructureError && !state.timedOut,
      requiredViews,
      timedOut: state.timedOut,
      ...(resolvedInfra ? { infrastructureError: resolvedInfra } : {}),
    },
  };
}
