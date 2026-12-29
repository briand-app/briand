import { useSyncExternalStore } from 'react';

/**
 * Light, dark, or whatever the device prefers. The choice is kept in this browser and written to
 * `data-theme` on the root element, which the tokens in styles.css read. public/theme.js applies the
 * same rule before first paint; keep the storage key and the rule the same in both.
 */
export type ThemeChoice = 'system' | 'light' | 'dark';
export type Theme = 'light' | 'dark';

const KEY = 'briand:theme';
const PAGE_COLOR: Record<Theme, string> = { light: '#fdfbf6', dark: '#121322' };
const device = window.matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();

function saved(): ThemeChoice {
  try {
    const value = localStorage.getItem(KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

let choice = saved();
const current = (): Theme => (choice === 'system' ? (device.matches ? 'dark' : 'light') : choice);

function apply() {
  const theme = current();
  const explicit = choice === 'light' || choice === 'dark';
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    const media = meta.getAttribute('media') ?? '';
    const color = explicit
      ? PAGE_COLOR[theme]
      : media.includes('dark')
        ? PAGE_COLOR.dark
        : media.includes('light')
          ? PAGE_COLOR.light
          : PAGE_COLOR[theme];
    meta.setAttribute('content', color);
  }
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', explicit ? theme : 'light dark');
  for (const listener of listeners) listener();
}

export function setTheme(next: ThemeChoice) {
  choice = next;
  try {
    if (next === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next);
  } catch {
    /* Still applies for this visit. */
  }
  // Cross-fade where the browser can; otherwise switch at once.
  const page = document as Document & { startViewTransition?: (update: () => void) => unknown };
  if (page.startViewTransition && !window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    page.startViewTransition(apply);
  else apply();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The theme showing now, and what the user chose (which may be "system"). */
export function useTheme(): { theme: Theme; choice: ThemeChoice } {
  return { theme: useSyncExternalStore(subscribe, current), choice: useSyncExternalStore(subscribe, () => choice) };
}

device.addEventListener('change', () => {
  if (choice === 'system') apply();
});
window.addEventListener('storage', event => {
  if (event.key === KEY || event.key === null) {
    choice = saved();
    apply();
  }
});
apply();
