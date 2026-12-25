export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const scaled = bytes / 1024 ** exp;
  return `${scaled >= 10 || exp === 0 ? scaled.toFixed(0) : scaled.toFixed(1)} ${units[exp]}`;
}

export function formatHost(url: string, options?: { includePort?: boolean }): string {
  try {
    const parsed = new URL(url.replace(/\{[^}]+\}/g, 'example'));
    return options?.includePort ? parsed.host : parsed.hostname;
  } catch {
    return url;
  }
}

export function httpsHostname(url?: string): string | undefined {
  if (!url || !url.startsWith('https://')) return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

export function formatProtocolLabel(protocolUri: string): string {
  try {
    const parsed = new URL(protocolUri);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const name = segments.at(-2) || segments.at(-1) || parsed.hostname;
    return name.replace(/-/g, ' ');
  } catch {
    return protocolUri;
  }
}

export async function copyTextToClipboard(text: string, options?: { fallbackExecCommand?: boolean }): Promise<boolean> {
  let copied = false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    /* Fall back to synchronous textarea copy below when async user gesture expired */
  }
  if (!copied && options?.fallbackExecCommand !== false && typeof document !== 'undefined') {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'true');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      const previous = document.activeElement;
      try {
        ta.focus({ preventScroll: true });
        ta.select();
        copied = document.execCommand('copy');
      } finally {
        ta.remove();
        if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
      }
    } catch {
      /* Ignore in non-DOM test environments */
    }
  }
  return copied;
}
