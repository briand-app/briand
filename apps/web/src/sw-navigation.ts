/** Resolves a notification click URL strictly within the service worker origin, falling back to Inbox. */
export function resolveNotificationClickUrl(rawUrl: unknown, origin: string): string {
  const fallback = `${origin}/?view=activity`;
  if (typeof rawUrl !== 'string' || !rawUrl) return fallback;
  try {
    const parsed = new URL(rawUrl, origin);
    if (parsed.origin === origin) return parsed.toString();
  } catch {
    // Fall back to Inbox.
  }
  return fallback;
}

/** Picks in-place postMessage navigation in confidential mode so the live attested enclave session stays open. */
export function resolveNotificationClickMode(options: {
  isConfidential: boolean;
  clientSupportsNavigate: boolean;
}): 'postMessage' | 'navigate' | 'focusOnly' {
  if (options.isConfidential) return 'postMessage';
  return options.clientSupportsNavigate ? 'navigate' : 'focusOnly';
}
