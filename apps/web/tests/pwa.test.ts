import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { finalizePrivateStaticBuild } from '../scripts/build-private.mjs';
import {
  MAX_DRAFT_CHARS,
  clearAllOwnerDrafts,
  clearSavedDraft,
  clearSavedDraftIfMatches,
  mergeSavedDraft,
  readSavedDraft,
  writeSavedDraft,
} from '../src/chat/draft-storage';
import { setConfidentialModeForTesting } from '../src/confidential/config';
import {
  canNativeShare,
  computeMobileViewportState,
  consumeLaunchShortcut,
  hapticTap,
  nativeShare,
  normalizeLaunchUrl,
  requestPersistentStorage,
  resolveExternalLaunchAction,
  subscribeLaunchQueue,
  syncAppBadge,
  updateMobileViewportBaseline,
} from '../src/pwa';
import { resolveNotificationClickMode, resolveNotificationClickUrl } from '../src/sw-navigation';

const publicDir = resolve(dirname(fileURLToPath(import.meta.url)), '../public');

describe('PWA manifest, assets, and helpers', () => {
  it('ships valid icons, maskable icon, and shortcuts in manifest.webmanifest and scopes focus-existing to private builds', async () => {
    const manifest = JSON.parse(readFileSync(resolve(publicDir, 'manifest.webmanifest'), 'utf8')) as {
      launch_handler?: { client_mode?: string };
      icons: Array<{ src: string; sizes: string; purpose?: string }>;
      shortcuts: Array<{ name: string; url: string; icons?: Array<{ src: string }> }>;
    };

    expect(manifest.launch_handler).toBeUndefined();
    expect(manifest.icons.some(i => i.sizes === '192x192' && i.purpose === 'any')).toBe(true);
    expect(manifest.icons.some(i => i.sizes === '512x512' && i.purpose === 'any')).toBe(true);
    expect(manifest.icons.some(i => i.sizes === '512x512' && i.purpose === 'maskable')).toBe(true);

    for (const icon of manifest.icons) {
      expect(existsSync(resolve(publicDir, icon.src.replace(/^\//, '')))).toBe(true);
    }
    expect(existsSync(resolve(publicDir, 'badge-96.png'))).toBe(true);

    const urls = manifest.shortcuts.map(s => s.url);
    expect(urls).toEqual(['/?new=1', '/?new=1&voice=1', '/?view=activity', '/?view=search']);

    const dir = mkdtempSync(join(tmpdir(), 'briand-pwa-priv-'));
    const origPin = process.env.VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256;
    try {
      writeFileSync(
        join(dir, 'manifest.webmanifest'),
        readFileSync(resolve(publicDir, 'manifest.webmanifest'), 'utf8'),
      );
      process.env.VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256 =
        '1e133afd1a2ece1474f7676566035752a10d597868731ba13c7f4c9bb6406dc6';
      await finalizePrivateStaticBuild(dir);
      const privManifest = JSON.parse(readFileSync(join(dir, 'manifest.webmanifest'), 'utf8')) as {
        launch_handler?: { client_mode?: string };
        share_target?: unknown;
        file_handlers?: Array<{ action: string; accept: Record<string, string[]> }>;
      };
      expect(privManifest.launch_handler?.client_mode).toBe('focus-existing');
      expect('share_target' in privManifest).toBe(false);
      expect(privManifest.file_handlers?.length).toBeGreaterThan(0);
      const accept = privManifest.file_handlers?.[0]?.accept ?? {};
      expect(accept['application/pdf']).toEqual(['.pdf']);
      expect(accept['text/markdown']).toEqual(['.md', '.markdown']);
      expect(accept['text/x-markdown']).toEqual(['.md', '.markdown']);
      expect(accept['text/csv']).toEqual(['.csv']);
      expect(accept['application/csv']).toEqual(['.csv']);
      expect(accept['application/vnd.ms-excel']).toEqual(['.csv']);
      expect(accept['application/json']).toEqual(['.json']);
      expect(accept['text/json']).toEqual(['.json']);
    } finally {
      if (origPin === undefined) delete process.env.VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256;
      else process.env.VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256 = origPin;
      rmSync(dir, { recursive: true, force: true });
    }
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

  it('normalizeLaunchUrl and resolveExternalLaunchAction deduplicate normalized initial launches and handle shortcuts', () => {
    const origin = 'https://private.briand.app';
    expect(normalizeLaunchUrl(new URL(`${origin}/chat/?new=1#`))).toBe(`${origin}/chat?new=1`);
    expect(normalizeLaunchUrl(new URL(`${origin}/chat?new=1`))).toBe(`${origin}/chat?new=1`);

    const first = resolveExternalLaunchAction(new URL(`${origin}/chat/?new=1#`), {
      fromLaunchQueue: true,
      skippedInitialLaunch: false,
      initialNormalizedUrl: normalizeLaunchUrl(new URL(`${origin}/chat?new=1`)),
      currentRelative: '/chat',
    });
    expect(first).toEqual({ skippedInitialLaunch: true, action: { kind: 'ignore' } });

    const secondShortcut = resolveExternalLaunchAction(new URL(`${origin}/?new=1&voice=1`), {
      fromLaunchQueue: true,
      skippedInitialLaunch: first.skippedInitialLaunch,
      initialNormalizedUrl: normalizeLaunchUrl(new URL(`${origin}/chat?new=1`)),
      currentRelative: '/chat',
    });
    expect(secondShortcut).toEqual({
      skippedInitialLaunch: true,
      action: { kind: 'shortcut', startNewChat: true, startVoice: true },
    });

    const bareIcon = resolveExternalLaunchAction(new URL(`${origin}/`), {
      fromLaunchQueue: true,
      skippedInitialLaunch: true,
      initialNormalizedUrl: `${origin}/`,
      currentRelative: '/?view=search',
    });
    expect(bareIcon.action).toEqual({ kind: 'ignore' });

    const nonRootPath = resolveExternalLaunchAction(new URL(`${origin}/chat`), {
      fromLaunchQueue: false,
      skippedInitialLaunch: true,
      initialNormalizedUrl: `${origin}/`,
      currentRelative: '/?view=search',
    });
    expect(nonRootPath.action).toEqual({ kind: 'navigate', relativeUrl: '/chat' });

    const sameView = resolveExternalLaunchAction(new URL(`${origin}/?view=activity`), {
      fromLaunchQueue: false,
      skippedInitialLaunch: true,
      initialNormalizedUrl: `${origin}/`,
      currentRelative: '/?view=activity',
    });
    expect(sameView.action).toEqual({ kind: 'ignore' });

    const nav = resolveExternalLaunchAction(new URL(`${origin}/?view=activity`), {
      fromLaunchQueue: false,
      skippedInitialLaunch: true,
      initialNormalizedUrl: `${origin}/`,
      currentRelative: '/',
    });
    expect(nav.action).toEqual({ kind: 'navigate', relativeUrl: '/?view=activity' });
  });

  it('sw-navigation validates same-origin URLs and picks postMessage in confidential mode', () => {
    const origin = 'https://private.briand.app';
    expect(resolveNotificationClickUrl('/?view=search', origin)).toBe(`${origin}/?view=search`);
    expect(resolveNotificationClickUrl(`${origin}/?view=activity`, origin)).toBe(`${origin}/?view=activity`);
    expect(resolveNotificationClickUrl('https://evil.example/steal', origin)).toBe(`${origin}/?view=activity`);
    expect(resolveNotificationClickUrl(undefined, origin)).toBe(`${origin}/?view=activity`);

    expect(resolveNotificationClickMode({ isConfidential: true, clientSupportsNavigate: true })).toBe('postMessage');
    expect(resolveNotificationClickMode({ isConfidential: false, clientSupportsNavigate: true })).toBe('navigate');
    expect(resolveNotificationClickMode({ isConfidential: false, clientSupportsNavigate: false })).toBe('focusOnly');
  });

  it('declares categories and valid narrow/wide PNG screenshots in manifest.webmanifest', () => {
    const manifest = JSON.parse(readFileSync(resolve(publicDir, 'manifest.webmanifest'), 'utf8')) as {
      categories?: string[];
      screenshots?: Array<{ src: string; sizes: string; type: string; form_factor?: string }>;
    };
    expect(manifest.categories).toEqual(['productivity', 'utilities']);
    expect(manifest.screenshots?.length).toBeGreaterThanOrEqual(2);
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    for (const shot of manifest.screenshots ?? []) {
      const filePath = resolve(publicDir, shot.src.replace(/^\//, ''));
      expect(existsSync(filePath)).toBe(true);
      const bytes = readFileSync(filePath);
      expect(bytes.subarray(0, 8).equals(pngMagic)).toBe(true);
      const width = bytes.readUInt32BE(16);
      const height = bytes.readUInt32BE(20);
      expect(`${width}x${height}`).toBe(shot.sizes);
    }
    expect(manifest.screenshots?.some(s => s.form_factor === 'narrow')).toBe(true);
    expect(manifest.screenshots?.some(s => s.form_factor === 'wide')).toBe(true);
  });

  it('computeMobileViewportState detects open mobile virtual keyboards only when an editable field is focused', () => {
    // iOS Safari (layout innerHeight stays tall while visualViewport shrinks).
    expect(
      computeMobileViewportState({
        innerWidth: 390,
        innerHeight: 844,
        viewportHeight: 512,
        viewportOffsetTop: 24,
        activeTagName: 'TEXTAREA',
      }),
    ).toEqual({ mobile: true, keyboardOpen: true, heightPx: 512, offsetTopPx: 24 });

    // Android Chrome interactive-widget=resizes-content (innerHeight and visualViewport shrink together from baselineHeight).
    expect(
      computeMobileViewportState({
        innerWidth: 390,
        innerHeight: 520,
        viewportHeight: 520,
        viewportOffsetTop: 0,
        baselineHeight: 844,
        viewportScale: 1,
        activeTagName: 'TEXTAREA',
      }),
    ).toEqual({ mobile: true, keyboardOpen: true, heightPx: 520, offsetTopPx: 0 });

    // Pinch-zoomed viewport must not be misclassified as an open keyboard.
    expect(
      computeMobileViewportState({
        innerWidth: 390,
        innerHeight: 844,
        viewportHeight: 512,
        viewportOffsetTop: 0,
        viewportScale: 1.5,
        activeTagName: 'TEXTAREA',
      }).keyboardOpen,
    ).toBe(false);

    // Non-text inputs (checkbox, file, button) do not open a virtual keyboard.
    expect(
      computeMobileViewportState({
        innerWidth: 390,
        innerHeight: 844,
        viewportHeight: 512,
        viewportOffsetTop: 0,
        activeTagName: 'INPUT',
        activeInputType: 'checkbox',
      }).keyboardOpen,
    ).toBe(false);

    expect(
      computeMobileViewportState({
        innerWidth: 390,
        innerHeight: 844,
        viewportHeight: 512,
        viewportOffsetTop: 0,
        activeTagName: 'BUTTON',
      }).keyboardOpen,
    ).toBe(false);

    expect(
      computeMobileViewportState({
        innerWidth: 1280,
        innerHeight: 800,
        viewportHeight: 500,
        viewportOffsetTop: 0,
        activeTagName: 'TEXTAREA',
      }).keyboardOpen,
    ).toBe(false);

    // Text inputs (explicit type or omitted default) and contentEditable elements qualify.
    expect(
      computeMobileViewportState({
        innerWidth: 390,
        innerHeight: 844,
        viewportHeight: 520,
        viewportOffsetTop: 0,
        activeTagName: 'INPUT',
        activeInputType: 'text',
      }).keyboardOpen,
    ).toBe(true);
    expect(
      computeMobileViewportState({
        innerWidth: 390,
        innerHeight: 844,
        viewportHeight: 520,
        viewportOffsetTop: 0,
        activeTagName: 'INPUT',
      }).keyboardOpen,
    ).toBe(true);
    expect(
      computeMobileViewportState({
        innerWidth: 390,
        innerHeight: 844,
        viewportHeight: 520,
        viewportOffsetTop: 0,
        activeTagName: 'DIV',
        activeContentEditable: true,
      }).keyboardOpen,
    ).toBe(true);

    // Exact scale (1.05 vs 1.06) and delta (150 vs 151) boundaries.
    expect(
      computeMobileViewportState({
        innerWidth: 390,
        innerHeight: 844,
        viewportHeight: 693,
        viewportOffsetTop: 0,
        viewportScale: 1.05,
        activeTagName: 'TEXTAREA',
      }).keyboardOpen,
    ).toBe(true);
    expect(
      computeMobileViewportState({
        innerWidth: 390,
        innerHeight: 844,
        viewportHeight: 693,
        viewportOffsetTop: 0,
        viewportScale: 1.06,
        activeTagName: 'TEXTAREA',
      }).keyboardOpen,
    ).toBe(false);
    expect(
      computeMobileViewportState({
        innerWidth: 390,
        innerHeight: 844,
        viewportHeight: 694,
        viewportOffsetTop: 0,
        viewportScale: 1,
        activeTagName: 'TEXTAREA',
      }).keyboardOpen,
    ).toBe(false);

    // Orientation round-trip with keyboard open preserves each width bucket's full baseline.
    const baseline = { buckets: new Map<number, number>() };
    expect(updateMobileViewportBaseline(baseline, { width: 390, currentHeight: 844, editableFocused: false })).toBe(
      844,
    );
    expect(updateMobileViewportBaseline(baseline, { width: 667, currentHeight: 375, editableFocused: false })).toBe(
      375,
    );
    // Open keyboard in portrait, rotate to landscape, then rotate back to portrait — both keep cached full baselines.
    expect(updateMobileViewportBaseline(baseline, { width: 390, currentHeight: 520, editableFocused: true })).toBe(844);
    const landscapeBaseline = updateMobileViewportBaseline(baseline, {
      width: 667,
      currentHeight: 190,
      editableFocused: true,
    });
    expect(landscapeBaseline).toBe(375);
    expect(
      computeMobileViewportState({
        innerWidth: 667,
        innerHeight: 190,
        viewportHeight: 190,
        viewportOffsetTop: 0,
        baselineHeight: landscapeBaseline,
        viewportScale: 1,
        activeTagName: 'TEXTAREA',
      }).keyboardOpen,
    ).toBe(true);
    const portraitReturned = updateMobileViewportBaseline(baseline, {
      width: 390,
      currentHeight: 520,
      editableFocused: true,
    });
    expect(portraitReturned).toBe(844);
    expect(
      computeMobileViewportState({
        innerWidth: 390,
        innerHeight: 520,
        viewportHeight: 520,
        viewportOffsetTop: 0,
        baselineHeight: portraitReturned,
        viewportScale: 1,
        activeTagName: 'TEXTAREA',
      }).keyboardOpen,
    ).toBe(true);
    // Blurring allows baseline to follow browser toolbar chrome shrinkage.
    expect(updateMobileViewportBaseline(baseline, { width: 390, currentHeight: 790, editableFocused: false })).toBe(
      790,
    );
    // Growing while still focused (e.g. keyboard dismissed via hardware back) updates baseline upward.
    expect(updateMobileViewportBaseline(baseline, { width: 390, currentHeight: 844, editableFocused: true })).toBe(844);
  });

  it('declares light and dark theme-color meta tags in index.html and preserves media colors in system mode', () => {
    const html = readFileSync(resolve(publicDir, '../index.html'), 'utf8');
    expect(html).toContain('<meta name="theme-color" media="(prefers-color-scheme: light)" content="#fdfbf6" />');
    expect(html).toContain('<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#121322" />');

    const themeJs = readFileSync(resolve(publicDir, 'theme.js'), 'utf8');
    expect(themeJs).toContain('querySelectorAll(\'meta[name="theme-color"]\')');

    let updated: string[] = [];
    let schemeValue = '';
    const metas = [
      {
        getAttribute: () => '(prefers-color-scheme: light)',
        setAttribute: (_k: string, v: string) => updated.push(`light:${v}`),
      },
      {
        getAttribute: () => '(prefers-color-scheme: dark)',
        setAttribute: (_k: string, v: string) => updated.push(`dark:${v}`),
      },
    ];
    let savedChoice: string | null = 'light';
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const origStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { matchMedia: () => ({ matches: true }) },
    });
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: () => savedChoice },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        documentElement: { setAttribute() {}, style: { colorScheme: '' } },
        querySelectorAll: () => metas,
        querySelector: () => ({
          setAttribute: (_k: string, v: string) => {
            schemeValue = v;
          },
        }),
      },
    });
    try {
      // Explicit light overrides both meta tags and color-scheme.
      new Function(themeJs)();
      expect(updated).toEqual(['light:#fdfbf6', 'dark:#fdfbf6']);
      expect(schemeValue).toBe('light');

      // System mode preserves distinct media colors and color-scheme="light dark".
      updated = [];
      savedChoice = null;
      new Function(themeJs)();
      expect(updated).toEqual(['light:#fdfbf6', 'dark:#121322']);
      expect(schemeValue).toBe('light dark');
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
      Object.defineProperty(globalThis, 'document', { configurable: true, value: origDocument });
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origStorage });
    }
  });

  it('subscribeLaunchQueue delivers non-empty local files via getFile() and respects unsubscribe', async () => {
    const origWindow = globalThis.window;
    let registered: ((params: { targetURL?: string; files?: Array<{ getFile(): Promise<File> }> }) => void) | null =
      null;
    const receivedFiles: string[] = [];
    const errors: Array<{ emptyCount: number; failedCount: number }> = [];
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: { origin: 'https://private.briand.app' },
        launchQueue: {
          setConsumer(fn: typeof registered) {
            registered = fn;
          },
        },
      },
    });
    try {
      const unsubscribe = subscribeLaunchQueue(
        () => {},
        files => receivedFiles.push(...files.map(f => f.name)),
        err => errors.push(err),
      );
      registered!({
        files: [
          { getFile: async () => new File(['hello'], 'notes.md', { type: 'text/markdown' }) },
          { getFile: async () => new File([], 'empty.txt', { type: 'text/plain' }) },
          { getFile: async () => Promise.reject(new Error('Permission denied')) },
        ],
      });
      await new Promise(r => setTimeout(r, 15));
      unsubscribe();
      registered!({
        files: [{ getFile: async () => new File(['late'], 'late.txt', { type: 'text/plain' }) }],
      });
      await new Promise(r => setTimeout(r, 15));
      expect(receivedFiles).toEqual(['notes.md']);
      expect(errors).toEqual([{ emptyCount: 1, failedCount: 1 }]);
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
    }
  });

  it('nativeShare maps shared/cancelled/unsupported and hapticTap respects reduced motion', async () => {
    const origNav = globalThis.navigator;
    const origWindow = globalThis.window;
    const patterns: Array<number | number[]> = [];
    try {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
      expect(await nativeShare({ title: 'Test', text: 'Hi' })).toBe('unsupported');

      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          share: async () => {},
          vibrate: (p: number | number[]) => {
            patterns.push(p);
            return true;
          },
        },
      });
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { matchMedia: () => ({ matches: false }) },
      });
      expect(await nativeShare({ title: 'Test', text: 'Hi' })).toBe('shared');
      hapticTap('light');
      hapticTap('medium');
      hapticTap('success');
      expect(patterns).toEqual([10, 18, [12, 40, 18]]);

      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { matchMedia: () => ({ matches: true }) },
      });
      hapticTap('medium');
      expect(patterns).toEqual([10, 18, [12, 40, 18]]);

      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          share: async () => {
            throw new DOMException('Cancelled', 'AbortError');
          },
        },
      });
      expect(await nativeShare({ title: 'Test', url: 'https://briand.app' })).toBe('cancelled');

      // InvalidStateError (double-tap while share sheet is open) maps to cancelled without overwriting clipboard.
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          share: async () => {
            throw new DOMException('Share already in progress', 'InvalidStateError');
          },
        },
      });
      expect(await nativeShare({ title: 'Test', url: 'https://briand.app' })).toBe('cancelled');

      // canShare() returning false short-circuits before calling navigator.share().
      let shareCalled = false;
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          canShare: () => false,
          share: async () => {
            shareCalled = true;
          },
        },
      });
      expect(canNativeShare({ title: 'Test', url: 'https://briand.app' })).toBe(false);
      expect(await nativeShare({ title: 'Test', url: 'https://briand.app' })).toBe('unsupported');
      expect(shareCalled).toBe(false);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
    }
  });

  it('draft-storage persists, truncates, prunes to 20 per owner, clears on switch, and uses sessionStorage in confidential mode', () => {
    const makeMemoryStorage = (): Storage => {
      const map = new Map<string, string>();
      return {
        get length() {
          return map.size;
        },
        clear: () => map.clear(),
        getItem: k => map.get(k) ?? null,
        key: i => [...map.keys()][i] ?? null,
        removeItem: k => void map.delete(k),
        setItem: (k, v) => void map.set(k, v),
      };
    };

    const store = makeMemoryStorage();
    let getItemCalls = 0;
    const countedStore: Storage = {
      get length() {
        return store.length;
      },
      clear: () => store.clear(),
      getItem: k => {
        getItemCalls += 1;
        return store.getItem(k);
      },
      key: i => store.key(i),
      removeItem: k => store.removeItem(k),
      setItem: (k, v) => store.setItem(k, v),
    };
    const owner = 'did:dht:alice';
    writeSavedDraft(owner, 'conv-1', 'hello world', countedStore);
    expect(getItemCalls).toBe(0);
    expect(readSavedDraft(owner, 'conv-1', store)).toBe('hello world');

    // clearSavedDraftIfMatches preserves newer edits and clears matching sent drafts (including trimmed retries).
    clearSavedDraftIfMatches(owner, 'conv-1', 'different draft', store);
    expect(readSavedDraft(owner, 'conv-1', store)).toBe('hello world');
    clearSavedDraftIfMatches(owner, 'conv-1', 'hello world', store);
    expect(readSavedDraft(owner, 'conv-1', store)).toBe('');

    writeSavedDraft(owner, 'conv-1', 'hello world ', store);
    clearSavedDraftIfMatches(owner, 'conv-1', 'hello world', store);
    expect(readSavedDraft(owner, 'conv-1', store)).toBe('');

    // mergeSavedDraft preserves existing new-chat drafts when Ask Briand supplies a prompt without duplicating repeats.
    expect(mergeSavedDraft('unsent note', 'Tell me about this item')).toBe('unsent note\nTell me about this item');
    expect(mergeSavedDraft('unsent note\nTell me about this item', 'Tell me about this item')).toBe(
      'unsent note\nTell me about this item',
    );
    expect(mergeSavedDraft('unsent note', '   ')).toBe('unsent note');

    writeSavedDraft(owner, 'conv-1', 'hello world', store);
    writeSavedDraft(owner, 'conv-1', '   ', store);
    expect(readSavedDraft(owner, 'conv-1', store)).toBe('');

    writeSavedDraft(owner, null, 'a'.repeat(25_000), store);
    expect(readSavedDraft(owner, null, store).length).toBe(24_000);
    clearSavedDraft(owner, null, store);
    expect(readSavedDraft(owner, null, store)).toBe('');

    const origNow = Date.now;
    let tick = 1000;
    Date.now = () => ++tick;
    try {
      for (let i = 0; i < 25; i++) {
        writeSavedDraft(owner, `c-${i}`, `draft-${i}`, store);
      }
    } finally {
      Date.now = origNow;
    }
    expect(readSavedDraft(owner, 'c-0', store)).toBe('');
    expect(readSavedDraft(owner, 'c-4', store)).toBe('');
    expect(readSavedDraft(owner, 'c-5', store)).toBe('draft-5');
    expect(readSavedDraft(owner, 'c-24', store)).toBe('draft-24');

    // Equal updatedAt tie-break must NEVER evict the draft currently being written (even when its key sorts first).
    const sameTsStore = makeMemoryStorage();
    Date.now = () => 5000;
    try {
      for (let i = 0; i < 20; i++) {
        writeSavedDraft(owner, `z-${i}`, `existing-${i}`, sameTsStore);
      }
      writeSavedDraft(owner, null, 'brand-new-draft', sameTsStore);
    } finally {
      Date.now = origNow;
    }
    expect(readSavedDraft(owner, null, sameTsStore)).toBe('brand-new-draft');
    expect(sameTsStore.length).toBe(20);

    // Quota failure during setItem evicts oldest other drafts for the same owner and retries cleanly.
    const quotaMap = new Map<string, string>();
    const quotaLimitBytes = 250;
    const quotaStore: Storage = {
      get length() {
        return quotaMap.size;
      },
      clear: () => quotaMap.clear(),
      getItem: k => quotaMap.get(k) ?? null,
      key: i => [...quotaMap.keys()][i] ?? null,
      removeItem: k => void quotaMap.delete(k),
      setItem: (k, v) => {
        const nextTotal =
          [...quotaMap.entries()].filter(([ek]) => ek !== k).reduce((sum, [, ev]) => sum + ev.length, 0) + v.length;
        if (nextTotal > quotaLimitBytes) throw new DOMException('Quota exceeded', 'QuotaExceededError');
        quotaMap.set(k, v);
      },
    };
    let qTick = 100;
    Date.now = () => ++qTick;
    try {
      writeSavedDraft(owner, 'old-1', 'x'.repeat(80), quotaStore);
      writeSavedDraft(owner, 'old-2', 'y'.repeat(80), quotaStore);
      writeSavedDraft(owner, 'new-big', 'z'.repeat(150), quotaStore);
    } finally {
      Date.now = origNow;
    }
    expect(readSavedDraft(owner, 'old-1', quotaStore)).toBe('');
    expect(readSavedDraft(owner, 'old-2', quotaStore)).toBe('');
    expect(readSavedDraft(owner, 'new-big', quotaStore)).toBe('z'.repeat(150));

    // Cold-start merge stays within MAX_DRAFT_CHARS while preserving newly typed/shared text.
    const longSaved = 's'.repeat(MAX_DRAFT_CHARS);
    const merged = mergeSavedDraft(longSaved, 'fresh shared note');
    expect(merged.length).toBe(MAX_DRAFT_CHARS);
    expect(merged.endsWith('\nfresh shared note')).toBe(true);

    writeSavedDraft('did:dht:bob', 'b-1', 'keep-bob', store);
    clearAllOwnerDrafts(owner, store);
    expect(readSavedDraft(owner, 'c-24', store)).toBe('');
    expect(readSavedDraft('did:dht:bob', 'b-1', store)).toBe('keep-bob');

    const origWindow = globalThis.window;
    const sess = makeMemoryStorage();
    const loc = makeMemoryStorage();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { sessionStorage: sess, localStorage: loc },
    });
    try {
      setConfidentialModeForTesting(true);
      writeSavedDraft(owner, 'priv', 'secret draft');
      expect(sess.length).toBe(1);
      expect(loc.length).toBe(0);
      expect(readSavedDraft(owner, 'priv')).toBe('secret draft');

      setConfidentialModeForTesting(false);
      writeSavedDraft(owner, 'std', 'std draft');
      expect(loc.length).toBe(1);
      expect(readSavedDraft(owner, 'std')).toBe('std draft');
    } finally {
      setConfidentialModeForTesting(undefined);
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
    }
  });
});
