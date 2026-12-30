import { ALLOWED_NATIVE_REDIRECT_SCHEMES, isLoopbackHttpUrl } from '@briand/shared/oauth-mcp';

const CONSENT_STORAGE_KEY = 'briand:confidential-oauth-consent:v1';

export interface PendingConfidentialOAuthConsent {
  txId: string;
  consentToken: string;
}

const defaultStorage = (): Storage | null => {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
};

/** Validates an OAuth redirect URL returned by `mcp-ingress` before navigating the browser. */
export function isSafeOAuthRedirectUrl(redirectUrl: string, expectedRedirectUri: string): boolean {
  try {
    const target = new URL(redirectUrl);
    const expected = new URL(expectedRedirectUri);
    if (target.username || target.password || target.hash) return false;
    if (
      target.protocol !== 'https:' &&
      !isLoopbackHttpUrl(target) &&
      !ALLOWED_NATIVE_REDIRECT_SCHEMES.has(target.protocol)
    ) {
      return false;
    }
    return (
      target.protocol === expected.protocol &&
      target.hostname === expected.hostname &&
      target.pathname === expected.pathname &&
      target.port === expected.port
    );
  } catch {
    return false;
  }
}

/** Captures `/?oauth_tx=...#consent=...`, stores in sessionStorage, and strips `#consent` from browser history. */
export function parseConfidentialOAuthConsentParams(
  locationLike?: { pathname: string; search: string; hash: string },
  options?: {
    replaceHistory?: (relativeUrl: string) => void;
    storage?: Storage | null;
    fallbackToStorage?: boolean;
  },
): PendingConfidentialOAuthConsent | null {
  const storage = options?.storage !== undefined ? options.storage : defaultStorage();
  const loc =
    locationLike ??
    (typeof window !== 'undefined'
      ? { pathname: window.location.pathname, search: window.location.search, hash: window.location.hash }
      : undefined);
  if (loc) {
    const searchParams = new URLSearchParams(loc.search);
    const hashParams = new URLSearchParams(loc.hash.replace(/^#/, ''));
    const txId = searchParams.get('oauth_tx')?.trim() ?? '';
    const consentToken = hashParams.get('consent')?.trim() ?? '';
    if (txId && consentToken) {
      const pending = { txId, consentToken };
      try {
        storage?.setItem(CONSENT_STORAGE_KEY, JSON.stringify(pending));
      } catch {}
      searchParams.delete('oauth_tx');
      hashParams.delete('consent');
      const nextSearch = searchParams.toString();
      const nextHash = hashParams.toString();
      const cleanUrl = `${loc.pathname || '/'}${nextSearch ? `?${nextSearch}` : ''}${nextHash ? `#${nextHash}` : ''}`;
      if (options?.replaceHistory) options.replaceHistory(cleanUrl);
      else if (typeof window !== 'undefined') window.history?.replaceState?.(null, '', cleanUrl);
      return pending;
    }
  }
  if (options?.fallbackToStorage === false) return null;
  try {
    const parsed = JSON.parse(
      storage?.getItem(CONSENT_STORAGE_KEY) ?? 'null',
    ) as Partial<PendingConfidentialOAuthConsent> | null;
    if (parsed?.txId && parsed?.consentToken) return { txId: parsed.txId, consentToken: parsed.consentToken };
  } catch {}
  return null;
}

export function clearPendingConfidentialOAuthConsent(storage?: Storage | null): void {
  try {
    (storage !== undefined ? storage : defaultStorage())?.removeItem(CONSENT_STORAGE_KEY);
  } catch {}
}

export function hasOAuthConsentLocationParams(locationLike: { search: string; hash: string }): boolean {
  return (
    new URLSearchParams(locationLike.search).has('oauth_tx') ||
    new URLSearchParams(locationLike.hash.replace(/^#/, '')).has('consent')
  );
}

/**
 * Intercepts confidential OAuth consent URLs (`/?oauth_tx=...#consent=...`) arriving via
 * PWA `focus-existing` (`launchQueue`) or service-worker navigation BEFORE `history.pushState`
 * so the `#consent` bearer token never enters browser history and React consent state updates immediately.
 * When `currentLocation` is provided, only scrubs browser history if `currentLocation` itself carries
 * `oauth_tx` or `consent` (preserving the user's active `/connections` or `/chat/<id>` URL on `focus-existing`).
 */
export function captureExternalOAuthConsentLaunch(
  target: Pick<URL, 'pathname' | 'search' | 'hash'>,
  options: {
    currentLocation?: Pick<Location, 'pathname' | 'search' | 'hash'>;
    replaceHistory: (cleanUrl: string) => void;
    onCaptured: (pending: PendingConfidentialOAuthConsent) => void;
    storage?: Storage | null;
  },
): boolean {
  const pending = parseConfidentialOAuthConsentParams(
    { pathname: target.pathname, search: target.search, hash: target.hash },
    {
      replaceHistory: cleanUrl => {
        const current = options.currentLocation;
        if (!current) {
          options.replaceHistory(cleanUrl);
          return;
        }
        if (!hasOAuthConsentLocationParams(current)) return;
        const searchParams = new URLSearchParams(current.search);
        const hashParams = new URLSearchParams(current.hash.replace(/^#/, ''));
        searchParams.delete('oauth_tx');
        hashParams.delete('consent');
        const nextSearch = searchParams.toString();
        const nextHash = hashParams.toString();
        options.replaceHistory(
          `${current.pathname || '/'}${nextSearch ? `?${nextSearch}` : ''}${nextHash ? `#${nextHash}` : ''}`,
        );
      },
      ...(options.storage !== undefined ? { storage: options.storage } : {}),
      fallbackToStorage: false,
    },
  );
  if (!pending) return false;
  options.onCaptured(pending);
  return true;
}
