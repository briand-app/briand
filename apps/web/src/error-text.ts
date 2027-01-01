import { ApiError, extractEntitlementErrorDetails, type EntitlementErrorDetails } from './api';

export function isConnectCancelledError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'ConnectDeniedError' ||
    (error as { code?: unknown }).code === 'CONNECT_DENIED' ||
    /connect cancelled|user (denied|rejected|cancelled)/i.test(error.message)
  );
}

export function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.trim() ? code.trim() : undefined;
}

export function errorStatusOf(error: unknown): number | undefined {
  if (error instanceof ApiError) return error.status;
  if (!error || typeof error !== 'object') return undefined;
  const raw = (error as { status?: unknown }).status;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw && typeof raw === 'object' && typeof (raw as { code?: unknown }).code === 'number') {
    return (raw as { code: number }).code;
  }
  return undefined;
}

export function errorDetailsOf(error: unknown): EntitlementErrorDetails | undefined {
  if (error instanceof ApiError && error.details) return error.details;
  if (!error || typeof error !== 'object') return undefined;
  const nested = (error as { details?: unknown }).details;
  return extractEntitlementErrorDetails(nested) ?? extractEntitlementErrorDetails(error);
}

const ENTITLEMENT_ERROR_CODES = new Set([
  'WEEKLY_LIMIT_REACHED',
  'AI_PLAN_EXPIRED',
  'COMPLETION_BUFFER_EXHAUSTED',
  'BACKGROUND_RESERVE_REACHED',
  'DREAM_SAFETY_CAP_REACHED',
  'ACCOUNT_SUSPENDED',
  'VM_SEAT_REQUIRED',
  'AI_PLAN_REQUIRED',
  'LLM_CREDITS_REQUIRED',
]);

export function isEntitlementErrorCode(code?: string): boolean {
  return Boolean(code && ENTITLEMENT_ERROR_CODES.has(code));
}

const TENANT_INACTIVE_PATTERN =
  /\b(?:not an active tenant|tenant\b[^.\n]*\bsuspended|enbox node for this identity is not active|enbox node isn['’]t active)\b/i;

const RENEWAL_REQUIRED_PATTERN =
  /\b(?:renew your wallet access|renew this browser|renew the browser wallet|wallet authorization needs renewing|wallet access was revoked|workspace permission (?:was revoked|expired)|reconnect your enbox wallet|browser session expired|wallet access isn['’]t active)\b/i;

const STORAGE_QUOTA_PATTERN = /\bTenantStorageQuotaExceeded\b|storage quota exceeded/i;

function errorMessageOf(errorOrMessage: unknown): string {
  if (typeof errorOrMessage === 'string') return errorOrMessage;
  return errorOrMessage instanceof Error ? errorOrMessage.message : '';
}

export function isTenantInactiveError(errorOrMessage: unknown, code?: string): boolean {
  const resolvedCode = code ?? errorCodeOf(errorOrMessage);
  if (resolvedCode === 'WORKSPACE_TENANT_INACTIVE') return true;
  return TENANT_INACTIVE_PATTERN.test(errorMessageOf(errorOrMessage));
}

export function isRenewalRequiredError(errorOrMessage: unknown, code?: string): boolean {
  if (isTenantInactiveError(errorOrMessage, code)) return false;
  const resolvedCode = code ?? errorCodeOf(errorOrMessage);
  if (resolvedCode === 'WORKSPACE_MANAGEMENT_REVOKED' || resolvedCode === 'BACKGROUND_PERMISSION_REQUIRED') return true;
  return RENEWAL_REQUIRED_PATTERN.test(errorMessageOf(errorOrMessage));
}

const TRANSIENT_WORKSPACE_ERROR_CODES = new Set([
  'SERVICE_WAKING',
  'WORKSPACE_IDENTITY_UNAVAILABLE',
  'WORKSPACE_DWN_UNAVAILABLE',
  'WORKSPACE_AUTH_UNAVAILABLE',
  'WORKSPACE_AUTH_BUSY',
]);

export function isTransientWorkspaceConnectError(error: unknown): boolean {
  if (isConnectCancelledError(error)) return false;
  const code = errorCodeOf(error);
  if (
    isEntitlementErrorCode(code) ||
    code === 'ACCOUNT_SUSPENDED' ||
    isTenantInactiveError(error, code) ||
    code === 'WORKSPACE_MANAGEMENT_REVOKED'
  ) {
    return false;
  }
  if (error instanceof ApiError) {
    if ([400, 401, 402, 403, 404, 409, 422].includes(error.status)) return false;
    return [502, 503, 504].includes(error.status) || TRANSIENT_WORKSPACE_ERROR_CODES.has(error.code ?? '');
  }
  if (error instanceof TypeError) return true;
  if (error instanceof Error) {
    if (TRANSIENT_WORKSPACE_ERROR_CODES.has(code ?? '')) return true;
    const status = errorStatusOf(error);
    if (status !== undefined && [400, 401, 402, 403, 404, 409, 422].includes(status)) return false;
    if (status !== undefined && [502, 503, 504].includes(status)) return true;
    if ((error as { cause?: unknown }).cause instanceof TypeError) return true;
    return /failed to start container|container suddenly disconnected|error proxying request to container|failed internal health check|still starting/i.test(
      error.message,
    );
  }
  return false;
}

function formatBucketLabel(bucket?: EntitlementErrorDetails['bucket']): string {
  if (bucket === 'image_gen') return 'Image';
  if (bucket === 'video_gen') return 'Video';
  return 'Private AI';
}

function formatShortResetDate(iso?: string): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

export function errorText(error: unknown): string {
  const code = errorCodeOf(error);
  const status = errorStatusOf(error);
  const details = errorDetailsOf(error);
  const message = error instanceof Error ? error.message : '';

  // Structured usage metering & entitlement codes MUST map BEFORE generic HTTP status checks.
  if (code === 'WEEKLY_LIMIT_REACHED') {
    if (details?.bucket === 'safety') {
      return 'Background safety check limit reached for this week.';
    }
    const bucketLabel = formatBucketLabel(details?.bucket);
    if (details?.isFinalWeek) {
      return `You’ve reached this week’s ${bucketLabel} allowance during your final week. Redeem an invite code in Settings → Plan & Usage to extend.`;
    }
    const resetLabel = formatShortResetDate(details?.resetsAt);
    return resetLabel
      ? `You’ve reached this week’s ${bucketLabel} allowance. It resets ${resetLabel}.`
      : `You’ve reached this week’s ${bucketLabel} allowance. Check Settings → Plan & Usage for your reset time.`;
  }
  if (code === 'COMPLETION_BUFFER_EXHAUSTED') {
    const bucketLabel = formatBucketLabel(details?.bucket);
    if (details?.isFinalWeek) {
      return `This week’s ${bucketLabel} completion buffer is full during your final week. Redeem an invite code in Settings → Plan & Usage to extend.`;
    }
    const resetLabel = formatShortResetDate(details?.resetsAt);
    return resetLabel
      ? `This week’s ${bucketLabel} completion buffer is full. Your allowance resets ${resetLabel}.`
      : `This week’s ${bucketLabel} completion buffer is full. Check Settings → Plan & Usage for your reset time.`;
  }
  if (code === 'BACKGROUND_RESERVE_REACHED') {
    const resetLabel = formatShortResetDate(details?.resetsAt);
    return resetLabel
      ? `Scheduled routines pause once 90% of this week’s Private AI allowance is used (resets ${resetLabel}). You can still run routines manually or chat normally.`
      : 'Scheduled routines pause once 90% of this week’s Private AI allowance is used. You can still run routines manually or chat normally.';
  }
  if (code === 'BACKGROUND_HOLD_BUSY') {
    return 'Your weekly Private AI allowance is temporarily held by active work. Try again shortly.';
  }
  if (code === 'SESSION_SPEND_CAP_EXCEEDED') {
    return 'Session usage limit reached. Start a new session to continue.';
  }
  if (code === 'DAILY_SPEND_CAP_EXCEEDED') {
    return 'Daily usage limit reached. Please try again later.';
  }
  if (code === 'TOO_MANY_CONCURRENT_TASKS') {
    return 'Too many concurrent tasks in progress. Please wait for a task to finish.';
  }
  if (code === 'OPERATOR_CAPACITY_LIMIT') {
    return 'Private AI is temporarily at capacity. Please try again shortly.';
  }
  if (code === 'DREAM_SAFETY_CAP_REACHED') {
    return 'Background memory dreaming is paused for this run; it will continue on the next scheduled run.';
  }
  if (code === 'AI_PLAN_EXPIRED' || code === 'AI_PLAN_REQUIRED' || code === 'LLM_CREDITS_REQUIRED') {
    return 'Your Private AI plan has ended. Your Chats, Library, Files, and Apps stay usable — redeem an invite code in Settings → Plan & Usage to continue.';
  }
  if (code === 'VM_SEAT_REQUIRED') {
    return 'An active workspace plan is required to run your workspace. Redeem an invite code in Settings → Plan & Usage.';
  }
  if (code === 'ACCOUNT_SUSPENDED') {
    return 'This account is currently paused. Contact support with your Support ID in Settings if you think this is a mistake.';
  }
  if (isTenantInactiveError(error, code)) {
    return 'This identity’s Enbox Node isn’t active. Activate storage in Enbox Wallet or disconnect and sign in with an active identity.';
  }
  if (code === 'WORKSPACE_MANAGEMENT_REVOKED') {
    return 'Your wallet access was revoked or expired. Renew wallet access to continue.';
  }
  if (code === 'QUOTA_EXCEEDED') {
    return 'You’ve reached your current Briand AI limit. Try again later or check Settings → Plan & Usage.';
  }
  if (code === 'RESPONSE_TOO_LARGE' || code === 'RPC_TOO_LARGE') {
    return 'That request or response was too large for the private channel. Try a shorter prompt or message.';
  }
  if (
    code === 'DWN_STORAGE_FULL' ||
    code === 'TenantStorageQuotaExceeded' ||
    status === 507 ||
    STORAGE_QUOTA_PATTERN.test(message)
  ) {
    return 'Your 1 GB cloud storage is full — read/delete items or manage storage in Enbox Wallet.';
  }
  if (code === 'DWN_PAYLOAD_TOO_LARGE' || status === 413) {
    return 'That item is too large to save to your Enbox Node.';
  }
  if (status === 402) {
    return 'Your Private AI allowance is currently paused. Check Settings → Plan & Usage for details.';
  }
  if (code === 'SERVICE_WAKING' || (status === 503 && /waking|container|starting/i.test(message))) {
    return 'Briand is waking up. Please try again in a few seconds.';
  }
  if (status === 429) {
    return 'You’re moving fast — wait a moment and try again.';
  }

  if (isConnectCancelledError(error)) return 'Wallet approval was cancelled. Nothing was shared.';
  if (/failed to put pkarr record/i.test(message)) {
    return 'Enbox couldn’t finish setting up this device. Check your connection and try again.';
  }
  if (error instanceof TypeError && /failed to fetch|load failed|networkerror/i.test(error.message)) {
    return 'Couldn’t reach Briand. Check your connection and try again.';
  }
  if (error instanceof Error) {
    if (code === 'InviteReceiptExpired') {
      return error.message;
    }
    if (/invite exhausted|invite.*invalid|invalid.*invite|invite.*expired/i.test(error.message)) {
      return 'That invite code is invalid, already used, or expired.';
    }
    if (/popup blocked/i.test(error.message)) {
      return 'Your browser blocked the Enbox Wallet window. Allow popups for this site, or connect with your phone instead.';
    }
    if (
      /failed to start container|container suddenly disconnected|error proxying request to container/i.test(
        error.message,
      )
    ) {
      return 'Briand took a moment too long to respond. Please try again.';
    }
    if (/sign in to inference|inference sign-in|authenticate this browser/i.test(error.message)) {
      return 'Your session needs a quick refresh. Try again or reconnect your Enbox wallet.';
    }
    if (/workspace permission could not be checked against your dwn/i.test(error.message)) {
      return 'Couldn’t reach your Enbox Node right now. Try again in a moment.';
    }
    const stripped = error.message.replace(/^\[@enbox\/[^\]]+\]\s*/, '').trim();
    if (stripped) return stripped;
  }
  return 'Something went wrong. Please try again.';
}
