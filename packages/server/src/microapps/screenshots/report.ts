import type { AppPreviewScreenshot, AppRuntimeCheckResult, AppVerificationSummary } from '@briand/shared/app-artifacts';
import { isRecord } from '@briand/shared/record-schema';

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

export function formatRuntimeIssuesForRepair(issues: readonly AppRuntimeIssue[]): string {
  const blocking = issues.filter(item => item.severity === 'error');
  const list = blocking.length ? blocking : issues;
  return [
    'The built app failed headless runtime verification in demo mode. Fix every runtime issue below while preserving working features:',
    ...list.slice(0, 12).map((issue, idx) => `${idx + 1}. [${issue.code}] ${issue.message}`),
  ].join('\n');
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

export function buildCaptureReport(state: {
  shots: readonly AppPreviewScreenshot[];
  issues: AppRuntimeIssue[];
  checkResults: AppRuntimeCheckResult[];
  requestedCheckIds: string[];
  desktopViewCompleted: boolean;
  requireMobileView: boolean;
  mobileViewCompleted: boolean;
  requireConnectView: boolean;
  connectViewCompleted: boolean;
  timedOut: boolean;
  infrastructureError?: { code: string; message: string };
}): AppPreviewCaptureReport {
  const sanitizedShots = sanitizePreviewScreenshots(state.shots);
  const requiredViews: Array<{ id: string; completed: boolean }> = [
    { id: 'desktop-overview', completed: state.desktopViewCompleted },
    ...(state.requireMobileView ? [{ id: 'mobile-overview', completed: state.mobileViewCompleted }] : []),
    ...(state.requireConnectView ? [{ id: 'connect-screen', completed: state.connectViewCompleted }] : []),
  ];
  const structuralBlocking = state.issues.filter(
    item => item.severity === 'error' && item.code !== 'INTENT_CHECK_FAILED',
  );
  const executedCheckIds = state.checkResults.map(item => item.id);
  const passedCheckIds = state.checkResults.filter(item => item.passed).map(item => item.id);
  const failedChecks = state.checkResults
    .filter(item => !item.passed)
    .map(item => ({
      id: item.id,
      kind: item.failureKind ?? 'assertion_failed',
      summary: (item.detail ?? 'Verification check failed.').replace(/\s+/g, ' ').trim().slice(0, 240),
    }));
  const allRequiredViewsCompleted = requiredViews.every(view => view.completed);
  const allRequestedChecksExecuted =
    state.requestedCheckIds.length === 0 || executedCheckIds.length >= state.requestedCheckIds.length;
  const structuralPassed =
    structuralBlocking.length === 0 && allRequiredViewsCompleted && !state.infrastructureError && !state.timedOut;

  let resolvedInfra = state.infrastructureError;
  if (!resolvedInfra && state.timedOut) {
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
        : `Headless app verification completed ${executedCheckIds.length} of ${state.requestedCheckIds.length} requested workflow checks.`,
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
    issues: state.issues,
    checks: state.checkResults,
    timedOut: state.timedOut,
    verification: {
      status,
      structuralPassed,
      requiredViews,
      requestedCheckIds: state.requestedCheckIds,
      executedCheckIds,
      passedCheckIds,
      failedChecks,
      timedOut: state.timedOut,
      ...(resolvedInfra ? { infrastructureError: resolvedInfra } : {}),
    },
  };
}
