import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { consumeLaunchShortcut, requestPersistentStorage, subscribeLaunchQueue, syncAppBadge } from '../src/pwa';

const publicDir = resolve(dirname(fileURLToPath(import.meta.url)), '../public');

describe('PWA manifest, assets, and helpers', () => {
  it('ships valid icons, maskable icon, launch_handler, and shortcuts in manifest.webmanifest', () => {
    const manifest = JSON.parse(readFileSync(resolve(publicDir, 'manifest.webmanifest'), 'utf8')) as {
      launch_handler?: { client_mode?: string };
      icons: Array<{ src: string; sizes: string; purpose?: string }>;
      shortcuts: Array<{ name: string; url: string; icons?: Array<{ src: string }> }>;
    };

    expect(manifest.launch_handler?.client_mode).toBe('focus-existing');
    expect(manifest.icons.some(i => i.sizes === '192x192' && i.purpose === 'any')).toBe(true);
    expect(manifest.icons.some(i => i.sizes === '512x512' && i.purpose === 'any')).toBe(true);
    expect(manifest.icons.some(i => i.sizes === '512x512' && i.purpose === 'maskable')).toBe(true);

    for (const icon of manifest.icons) {
      expect(existsSync(resolve(publicDir, icon.src.replace(/^\//, '')))).toBe(true);
    }
    expect(existsSync(resolve(publicDir, 'badge-96.png'))).toBe(true);

    const urls = manifest.shortcuts.map(s => s.url);
    expect(urls).toEqual(['/?new=1', '/?new=1&voice=1', '/?view=activity', '/?view=search']);
  });

  it('syncAppBadge calls setAppBadge for positive counts and clearAppBadge for zero', () => {
    const calls: string[] = [];
    const origNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        setAppBadge: async (n?: number) => {
          calls.push(`set:${n}`);
        },
        clearAppBadge: async () => {
          calls.push('clear');
        },
      },
    });
    try {
      syncAppBadge(3);
      syncAppBadge(0);
      syncAppBadge(-2);
      expect(calls).toEqual(['set:3', 'clear', 'clear']);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    }
  });

  it('consumeLaunchShortcut parses and strips ?new=1 and ?voice=1 while preserving other params', () => {
    const origWindow = globalThis.window;
    let replacedUrl = '';
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: { href: 'https://private.briand.app/?new=1&voice=1&foo=bar#top' },
        history: {
          replaceState: (_state: unknown, _title: string, nextUrl: string) => {
            replacedUrl = nextUrl;
          },
        },
      },
    });
    try {
      expect(consumeLaunchShortcut()).toEqual({ startNewChat: true, startVoice: true });
      expect(replacedUrl).toBe('/?foo=bar#top');
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
    }
  });

  it('requestPersistentStorage requests persistence in standalone mode and skips in normal ungranted tabs', async () => {
    const origNav = globalThis.navigator;
    const origWindow = globalThis.window;
    let persistCalls = 0;

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { matchMedia: () => ({ matches: false }) },
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        storage: {
          persisted: async () => false,
          persist: async () => {
            persistCalls += 1;
            return true;
          },
        },
      },
    });
    try {
      expect(await requestPersistentStorage()).toBe(false);
      expect(persistCalls).toBe(0);

      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { matchMedia: () => ({ matches: true }) },
      });
      expect(await requestPersistentStorage()).toBe(true);
      expect(persistCalls).toBe(1);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
    }
  });

  it('subscribeLaunchQueue delivers same-origin targetURLs, ignores cross-origin, and respects unsubscribe', () => {
    const origWindow = globalThis.window;
    let registered: ((params: { targetURL?: string }) => void) | null = null;
    const received: string[] = [];
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: { origin: 'https://private.briand.app' },
        launchQueue: {
          setConsumer(fn: (params: { targetURL?: string }) => void) {
            registered = fn;
          },
        },
      },
    });
    try {
      const unsubscribe = subscribeLaunchQueue(url => received.push(url.href));
      expect(registered).not.toBeNull();
      registered!({ targetURL: 'https://private.briand.app/?new=1&voice=1' });
      registered!({ targetURL: 'https://evil.example/?new=1' });
      registered!({ targetURL: '/?view=activity' });
      unsubscribe();
      registered!({ targetURL: '/?view=search' });
      expect(received).toEqual([
        'https://private.briand.app/?new=1&voice=1',
        'https://private.briand.app/?view=activity',
      ]);
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
    }
  });
});
