import {
  formatMeteringErrorMessage,
  isMeteringBucket,
  isMeteringErrorCode,
  type MeteringBucket,
} from '@briand/shared/account-overview';
import { ApiError } from './api';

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

export function isEntitlementErrorCode(code?: string): boolean {
  return (
    code === 'WEEKLY_LIMIT_REACHED' ||
    code === 'AI_PLAN_EXPIRED' ||
    code === 'VM_SEAT_REQUIRED' ||
    code === 'ROUTINE_RESERVE_REACHED' ||
    code === 'DAILY_SPEND_LIMIT' ||
    code === 'SESSION_SPEND_LIMIT'
  );
}

const TENANT_INACTIVE_PATTERN =
  /\b(?:not an active tenant|tenant\b[^.\n]*\bsuspended|enbox node for this identity is not active|enbox node isn['’]t active)\b/i;

const RENEWAL_REQUIRED_PATTERN =
  /\b(?:renew your wallet access|renew this browser|renew the browser wallet|wallet authorization needs renewing|wallet access was revoked|workspace permission (?:was revoked|expired)|reconnect your enbox wallet|browser session expired|wallet access isn['’]t active)\b/i;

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
  'METERING_UNAVAILABLE',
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
    code === 'DREAMING_CAP_REACHED' ||
    code === 'SAFETY_CAP_REACHED' ||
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

function errorMetaOf(error: unknown): { bucket?: MeteringBucket; resetsAt?: string } {
  if (!error || typeof error !== 'object') return {};
  const rawBucket = (error as { bucket?: unknown }).bucket;
  const rawResetsAt = (error as { resetsAt?: unknown }).resetsAt;
  return {
    ...(isMeteringBucket(rawBucket) ? { bucket: rawBucket } : {}),
    ...(typeof rawResetsAt === 'string' && rawResetsAt ? { resetsAt: rawResetsAt } : {}),
  };
}

function formatResetSuffix(resetsAt?: string): string {
  if (!resetsAt) return '';
  const ts = Date.parse(resetsAt);
  if (!Number.isFinite(ts) || ts <= Date.now()) return '';
  const dateLabel = new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return ` Resets ${dateLabel}.`;
}

export function errorText(error: unknown): string {
  const code = errorCodeOf(error);
  const status = errorStatusOf(error);
  const message = error instanceof Error ? error.message : '';

  if (isMeteringErrorCode(code)) {
    const meta = errorMetaOf(error);
    if (code === 'AI_PLAN_EXPIRED') {
      return 'Your 13-week Briand AI plan has ended. Redeem a new invite in Settings → Plan & Usage to continue.';
    }
    if (code === 'VM_SEAT_REQUIRED') {
      return 'An active Briand workspace plan is required. Redeem an invite code in Settings → Plan & Usage.';
    }
    if (code === 'ACCOUNT_SUSPENDED') {
      return 'This account is currently paused. Contact support if you think this is a mistake.';
    }
    const base = formatMeteringErrorMessage(code, meta);
    return code === 'WEEKLY_LIMIT_REACHED' ? `${base}${formatResetSuffix(meta.resetsAt)}` : base;
  }
  if (isTenantInactiveError(error, code)) {
    return 'This identity’s Enbox Node isn’t active. Activate storage in Enbox Wallet (Storage) or disconnect and sign in with an active identity.';
  }
  if (code === 'WORKSPACE_MANAGEMENT_REVOKED') {
    return 'Your wallet access was revoked or expired. Renew wallet access to continue.';
  }
  if (code === 'QUOTA_EXCEEDED') {
    return 'You’ve reached your current weekly allowance. Try again after the weekly reset or check Settings → Plan & Usage.';
  }
  if (code === 'RESPONSE_TOO_LARGE' || code === 'RPC_TOO_LARGE') {
    return 'That request or response was too large for the private channel. Try a shorter prompt or message.';
  }
  if (code === 'DWN_STORAGE_FULL' || status === 507 || (status === 402 && !code)) {
    return 'Your Enbox Node storage is full. Add more storage in Enbox Wallet and try again.';
  }
  if (code === 'DWN_PAYLOAD_TOO_LARGE' || status === 413) {
    return 'That item is too large to save to your Enbox Node.';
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
    if (
      code === 'InviteInvalid' ||
      code === 'ScopeUnavailable' ||
      /invite exhausted|invite.*invalid|invalid.*invite|invite.*expired|scope.*unavailable/i.test(error.message)
    ) {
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
