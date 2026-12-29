import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

type NavigatorWithPwa = Navigator & {
  standalone?: boolean;
  setAppBadge?: (count?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

export function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  if ((navigator as NavigatorWithPwa).standalone === true) return true;
  return Boolean(window.matchMedia?.('(display-mode: standalone)').matches);
}

export function isIosSafari(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return ios && !isStandalonePwa();
}

/**
 * Requests persistent browser storage so the local Enbox DWN cache and vault state
 * are not silently evicted under storage pressure. Runs silently in installed PWAs
 * (or when notifications are already granted) to avoid surprise prompts on desktop.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.persist !== 'function') return false;
  try {
    if (typeof navigator.storage.persisted === 'function' && (await navigator.storage.persisted())) {
      return true;
    }
    const pushGranted = typeof Notification !== 'undefined' && Notification.permission === 'granted';
    if (!isStandalonePwa() && !pushGranted) return false;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

/** Updates the OS home-screen / dock unread badge count when supported. */
export function syncAppBadge(count: number): void {
  if (typeof navigator === 'undefined') return;
  const nav = navigator as NavigatorWithPwa;
  const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  try {
    if (safeCount > 0 && typeof nav.setAppBadge === 'function') {
      void nav.setAppBadge(safeCount).catch(() => {});
    } else if (safeCount === 0 && typeof nav.clearAppBadge === 'function') {
      void nav.clearAppBadge().catch(() => {});
    }
  } catch {
    // Ignore unsupported badge states.
  }
}

interface LaunchFileHandleLike {
  getFile(): Promise<File>;
}

interface LaunchParamsLike {
  readonly targetURL?: string;
  readonly files?: ReadonlyArray<LaunchFileHandleLike>;
}

interface LaunchQueueLike {
  setConsumer(consumer: (params: LaunchParamsLike) => void): void;
}

type WindowWithLaunchQueue = Window & {
  launchQueue?: LaunchQueueLike;
};

/** Normalizes origin + pathname + search + hash so trailing slashes and bare `#` compare equal. */
export function normalizeLaunchUrl(url: URL): string {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const hash = url.hash === '#' ? '' : url.hash;
  return `${url.origin}${path}${url.search}${hash}`;
}

export type ExternalLaunchAction =
  | { kind: 'ignore' }
  | { kind: 'shortcut'; startNewChat: boolean; startVoice: boolean }
  | { kind: 'navigate'; relativeUrl: string };

/** Resolves an external launchQueue or service-worker target URL into a deterministic navigation action. */
export function resolveExternalLaunchAction(
  target: URL,
  options: {
    fromLaunchQueue: boolean;
    skippedInitialLaunch: boolean;
    initialNormalizedUrl: string;
    currentRelative: string;
  },
): { skippedInitialLaunch: boolean; action: ExternalLaunchAction } {
  if (
    options.fromLaunchQueue &&
    !options.skippedInitialLaunch &&
    normalizeLaunchUrl(target) === options.initialNormalizedUrl
  ) {
    return { skippedInitialLaunch: true, action: { kind: 'ignore' } };
  }
  const startNewChat = target.searchParams.get('new') === '1';
  const startVoice = target.searchParams.get('voice') === '1';
  if (startNewChat || startVoice) {
    return { skippedInitialLaunch: true, action: { kind: 'shortcut', startNewChat, startVoice } };
  }
  // Bare "/" from tapping the home-screen icon in focus-existing mode should
  // preserve the user's current chat or view rather than resetting navigation.
  const normalizedPath = target.pathname.replace(/\/+$/, '') || '/';
  if (normalizedPath === '/' && !target.search && !target.hash) {
    return { skippedInitialLaunch: true, action: { kind: 'ignore' } };
  }
  const nextRelative = target.pathname + target.search + target.hash;
  if (nextRelative === options.currentRelative) {
    return { skippedInitialLaunch: true, action: { kind: 'ignore' } };
  }
  return { skippedInitialLaunch: true, action: { kind: 'navigate', relativeUrl: nextRelative } };
}

/** Reads and removes one-shot PWA shortcut query flags (?new=1, ?voice=1) from the URL. */
export function consumeLaunchShortcut(): { startNewChat: boolean; startVoice: boolean } {
  if (typeof window === 'undefined') return { startNewChat: false, startVoice: false };
  const url = new URL(window.location.href);
  const startNewChat = url.searchParams.get('new') === '1';
  const startVoice = url.searchParams.get('voice') === '1';
  if (startNewChat || startVoice) {
    url.searchParams.delete('new');
    url.searchParams.delete('voice');
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
  return { startNewChat, startVoice };
}

export interface LaunchFilesError {
  emptyCount: number;
  failedCount: number;
}

/**
 * Listens for Launch Handler (focus-existing) target URLs and local-only `file_handlers`
 * launches when the user opens shortcuts or files in an installed PWA.
 */
export function subscribeLaunchQueue(
  onLaunchUrl: (url: URL) => void,
  onLaunchFiles?: (files: File[]) => void,
  onLaunchFilesError?: (detail: LaunchFilesError) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const queue = (window as WindowWithLaunchQueue).launchQueue;
  if (!queue || typeof queue.setConsumer !== 'function') return () => {};
  let active = true;
  queue.setConsumer(params => {
    if (!active) return;
    if (params?.files?.length && (onLaunchFiles || onLaunchFilesError)) {
      const readable = params.files.filter(handle => typeof handle?.getFile === 'function');
      let failedCount = params.files.length - readable.length;
      if (readable.length) {
        void Promise.allSettled(readable.map(handle => handle.getFile())).then(results => {
          if (!active) return;
          const nonEmpty: File[] = [];
          let emptyCount = 0;
          for (const r of results) {
            if (r.status === 'fulfilled') {
              if (r.value.size > 0) nonEmpty.push(r.value);
              else emptyCount += 1;
            } else {
              failedCount += 1;
            }
          }
          if (nonEmpty.length && onLaunchFiles) onLaunchFiles(nonEmpty);
          if ((emptyCount > 0 || failedCount > 0) && onLaunchFilesError) {
            onLaunchFilesError({ emptyCount, failedCount });
          }
        });
      } else if (failedCount > 0 && onLaunchFilesError) {
        onLaunchFilesError({ emptyCount: 0, failedCount });
      }
    }
    if (typeof params?.targetURL === 'string' && params.targetURL) {
      try {
        const parsed = new URL(params.targetURL, window.location.origin);
        if (parsed.origin === window.location.origin) onLaunchUrl(parsed);
      } catch {
        // Ignore malformed launch URLs.
      }
    }
  });
  return () => {
    active = false;
  };
}

export interface NativeShareData {
  title?: string;
  text?: string;
  url?: string;
}

/** Returns true when the browser exposes the Web Share API (and accepts `data` if provided). */
export function canNativeShare(data?: NativeShareData): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.share !== 'function') return false;
  if (data && typeof navigator.canShare === 'function') {
    try {
      return navigator.canShare(data);
    } catch {
      return false;
    }
  }
  return true;
}

/** Invokes the OS share sheet when supported, mapping cancellation and concurrent-share collisions cleanly. */
export async function nativeShare(data: NativeShareData): Promise<'shared' | 'cancelled' | 'unsupported'> {
  if (!canNativeShare(data)) return 'unsupported';
  try {
    await navigator.share(data);
    return 'shared';
  } catch (err) {
    const name =
      err instanceof Error || (typeof DOMException !== 'undefined' && err instanceof DOMException)
        ? err.name
        : undefined;
    if (name === 'AbortError' || name === 'InvalidStateError') return 'cancelled';
    return 'unsupported';
  }
}

/** Triggers a subtle haptic pulse on supporting devices (respecting reduced motion). */
export function hapticTap(pattern: 'light' | 'medium' | 'success' = 'light'): void {
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  try {
    navigator.vibrate(pattern === 'success' ? [12, 40, 18] : pattern === 'medium' ? 18 : 10);
  } catch {
    // Ignore blocked or unsupported vibration states.
  }
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let installSnapshot = { canPrompt: false, isStandalone: isStandalonePwa() };
const installListeners = new Set<() => void>();
let installEventsBound = false;

function publishInstallState() {
  const next = { canPrompt: Boolean(deferredPrompt), isStandalone: isStandalonePwa() };
  if (next.canPrompt === installSnapshot.canPrompt && next.isStandalone === installSnapshot.isStandalone) return;
  installSnapshot = next;
  for (const listener of installListeners) listener();
}

function bindInstallEvents() {
  if (installEventsBound || typeof window === 'undefined') return;
  installEventsBound = true;
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    publishInstallState();
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    publishInstallState();
    void requestPersistentStorage();
  });
  window.matchMedia?.('(display-mode: standalone)').addEventListener?.('change', publishInstallState);
}

bindInstallEvents();

const subscribeInstall = (listener: () => void) => {
  bindInstallEvents();
  installListeners.add(listener);
  return () => {
    installListeners.delete(listener);
  };
};

export function usePwaInstall() {
  const state = useSyncExternalStore(
    subscribeInstall,
    () => installSnapshot,
    () => installSnapshot,
  );
  const [installing, setInstalling] = useState(false);

  const promptInstall = useCallback(async (): Promise<'accepted' | 'dismissed' | 'unavailable'> => {
    const promptEvent = deferredPrompt;
    if (!promptEvent) return 'unavailable';
    setInstalling(true);
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      deferredPrompt = null;
      publishInstallState();
      if (choice.outcome === 'accepted') void requestPersistentStorage();
      return choice.outcome;
    } catch {
      deferredPrompt = null;
      publishInstallState();
      return 'dismissed';
    } finally {
      setInstalling(false);
    }
  }, []);

  return {
    canPrompt: state.canPrompt && !state.isStandalone,
    isStandalone: state.isStandalone,
    isIosSafari: isIosSafari(),
    installing,
    promptInstall,
  };
}

export interface MobileViewportState {
  mobile: boolean;
  keyboardOpen: boolean;
  heightPx: number;
  offsetTopPx: number;
}

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

function isEditableTarget(tagName?: string, inputType?: string, contentEditable?: boolean): boolean {
  const tag = (tagName ?? '').toUpperCase();
  if (tag === 'TEXTAREA' || contentEditable) return true;
  if (tag === 'INPUT') return !NON_TEXT_INPUT_TYPES.has((inputType ?? 'text').toLowerCase());
  return false;
}

/** Pure viewport classifier for mobile virtual-keyboard resizing (iOS Safari and Android Chrome resizes-content). */
export function computeMobileViewportState(input: {
  innerWidth: number;
  innerHeight: number;
  viewportHeight: number;
  viewportOffsetTop: number;
  baselineHeight?: number;
  viewportScale?: number;
  activeTagName?: string;
  activeInputType?: string;
  activeContentEditable?: boolean;
}): MobileViewportState {
  const mobile = input.innerWidth <= 760;
  const isEditableFocused = isEditableTarget(input.activeTagName, input.activeInputType, input.activeContentEditable);
  const isZoomed =
    typeof input.viewportScale === 'number' && Number.isFinite(input.viewportScale) && input.viewportScale > 1.05;
  const referenceHeight = Math.max(input.innerHeight, input.baselineHeight ?? input.innerHeight);
  const keyboardOpen = mobile && !isZoomed && isEditableFocused && referenceHeight - input.viewportHeight > 150;
  return {
    mobile,
    keyboardOpen,
    heightPx: Math.max(0, Math.round(input.viewportHeight)),
    offsetTopPx: Math.max(0, Math.round(input.viewportOffsetTop)),
  };
}

export interface MobileViewportBaseline {
  buckets: Map<number, number>;
}

/** Tracks per-width-bucket baseline heights so orientation round-trips while the keyboard is open keep full height. */
export function updateMobileViewportBaseline(
  state: MobileViewportBaseline,
  input: { width: number; currentHeight: number; editableFocused: boolean },
): number {
  const bucket = Math.round(input.width / 20);
  const existing = state.buckets.get(bucket);
  const next =
    existing === undefined || !input.editableFocused ? input.currentHeight : Math.max(existing, input.currentHeight);
  state.buckets.delete(bucket);
  state.buckets.set(bucket, next);
  if (state.buckets.size > 12) {
    const oldest = state.buckets.keys().next().value;
    if (oldest !== undefined) state.buckets.delete(oldest);
  }
  return next;
}

/** Tracks `window.visualViewport` so iOS/Android virtual keyboards shrink `.app-shell` cleanly and hide bottom tabs. */
export function useMobileViewport(): void {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const root = document.documentElement;
    const vv = window.visualViewport;
    let rafId = 0;
    const baseline: MobileViewportBaseline = { buckets: new Map() };

    const clear = () => {
      delete root.dataset.keyboardOpen;
      root.style.removeProperty('--app-vvh');
      root.style.removeProperty('--app-vv-top');
    };

    const sync = () => {
      rafId = 0;
      const active = document.activeElement as (HTMLElement & { type?: string }) | null;
      const currentHeight = Math.max(window.innerHeight, vv?.height ?? window.innerHeight);
      const editableFocused = isEditableTarget(active?.tagName, active?.type, active?.isContentEditable);
      const baselineHeight = updateMobileViewportBaseline(baseline, {
        width: window.innerWidth,
        currentHeight,
        editableFocused,
      });
      const state = computeMobileViewportState({
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        viewportHeight: vv?.height ?? window.innerHeight,
        viewportOffsetTop: vv?.offsetTop ?? 0,
        baselineHeight,
        viewportScale: vv?.scale,
        activeTagName: active?.tagName,
        activeInputType: active?.type,
        activeContentEditable: active?.isContentEditable,
      });
      if (state.keyboardOpen) {
        root.dataset.keyboardOpen = 'true';
        root.style.setProperty('--app-vvh', `${state.heightPx}px`);
        root.style.setProperty('--app-vv-top', `${state.offsetTopPx}px`);
      } else {
        clear();
      }
    };

    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(sync);
    };

    sync();
    vv?.addEventListener('resize', scheduleSync);
    vv?.addEventListener('scroll', scheduleSync);
    window.addEventListener('resize', scheduleSync);
    document.addEventListener('focusin', scheduleSync);
    document.addEventListener('focusout', scheduleSync);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      vv?.removeEventListener('resize', scheduleSync);
      vv?.removeEventListener('scroll', scheduleSync);
      window.removeEventListener('resize', scheduleSync);
      document.removeEventListener('focusin', scheduleSync);
      document.removeEventListener('focusout', scheduleSync);
      clear();
    };
  }, []);
}
