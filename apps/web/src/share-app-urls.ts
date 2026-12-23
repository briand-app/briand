export type ShareAppMode = 'sample' | 'wallet';

export interface ShareAppUrls {
  hostname: string;
  ownWalletUrl: string;
  sampleDataUrl?: string;
}

const DISALLOWED_SHARE_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'wallet.enbox.id', 'mint.enbox.id']);

const DISALLOWED_SHARE_PATH_RE =
  /(?:^|\/)(?:api|artifact|artifacts|jobs|connect|connectors|invite|invites|wallet|approve|oauth|background)(?:\/|$)/i;

/**
 * Normalize a published standalone micro-app URL for QR & link sharing.
 * Preserves legitimate served base paths, strips unrelated query/hash params,
 * enforces HTTPS, and rejects internal preview, job, connector, invite, or wallet URLs.
 */
export function buildShareAppUrls(
  rawUrl: string | undefined,
  options?: { supportsDemo?: boolean },
): ShareAppUrls | undefined {
  if (!rawUrl || typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('https://')) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) return undefined;
  const hostLower = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (DISALLOWED_SHARE_HOSTS.has(hostLower) || hostLower.endsWith('.local') || hostLower.endsWith('.internal')) {
    return undefined;
  }
  if (parsed.username || parsed.password) return undefined;
  if (DISALLOWED_SHARE_PATH_RE.test(parsed.pathname)) return undefined;

  const clean = new URL(parsed.origin + parsed.pathname);
  const ownWalletUrl = clean.toString();
  const supportsDemo = options?.supportsDemo !== false;
  const sampleDataUrl = supportsDemo ? `${clean.origin}${clean.pathname}?demo=1` : undefined;
  return {
    hostname: parsed.hostname,
    ownWalletUrl,
    ...(sampleDataUrl ? { sampleDataUrl } : {}),
  };
}
