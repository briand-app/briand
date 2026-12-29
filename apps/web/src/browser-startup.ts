import { prepareBrowser } from '@enbox/browser';
import { Workbox } from 'workbox-window';
import { requestPersistentStorage } from './pwa';

export interface ServiceWorkerUpdateState {
  available: boolean;
  updating: boolean;
  error?: string;
}
let snapshot: ServiceWorkerUpdateState = { available: false, updating: false };
const listeners = new Set<() => void>();
let registration: ServiceWorkerRegistration | undefined;
let workbox: Workbox | undefined;
let approved = false;
let startup: Promise<ServiceWorkerRegistration> | undefined;

function publish(next: ServiceWorkerUpdateState) {
  snapshot = next;
  for (const listener of listeners) listener();
}

/** The page owns update policy. A waiting worker never interrupts a conversation,
 * wallet ceremony, or draft merely because a new deployment became available. */
export const serviceWorkerUpdates = {
  getSnapshot: () => snapshot,
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  async applyUpdate(beforeUpdate: () => Promise<void>): Promise<void> {
    if (snapshot.updating) return;
    if (!registration || !workbox || !snapshot.available) return;
    if (typeof beforeUpdate !== 'function') throw new Error('Finish pending application work before updating.');
    publish({ ...snapshot, updating: true, error: undefined });
    try {
      await beforeUpdate();
      approved = true;
      if (registration.waiting) {
        workbox.messageSkipWaiting();
        setTimeout(() => {
          if (approved) location.reload();
        }, 5000);
      } else {
        location.reload(); // Another tab may already have approved this revision.
      }
    } catch (error) {
      approved = false;
      publish({
        available: true,
        updating: false,
        error: error instanceof Error ? error.message : 'The app could not update yet.',
      });
      throw error;
    }
  },
};

/** Await worker control and Enbox page polyfills before importing the app, which
 * initializes the browser wallet/connection store. Failure stays visible. */
export function prepareBrowserStartup(onStage?: (status: string) => void): Promise<ServiceWorkerRegistration> {
  return (startup ??= (async () => {
    if (!('serviceWorker' in navigator))
      throw new Error(
        'Briand needs a service worker, which this browser cannot run. Use an HTTPS connection and a supported browser.',
      );
    onStage?.('Registering offline support…');
    const base = import.meta.env.BASE_URL;
    workbox = new Workbox(`${base}${import.meta.env.DEV ? 'dev-sw.js?dev-sw' : 'sw.js'}`, {
      scope: base,
      type: 'module',
      updateViaCache: 'none',
    });
    const hadController = Boolean(navigator.serviceWorker.controller);
    workbox.addEventListener('waiting', () => publish({ available: true, updating: false }));
    workbox.addEventListener('controlling', () => {
      if (approved) location.reload();
      else if (hadController) publish({ available: true, updating: false });
    });
    const result = await workbox.register({ immediate: true });
    if (!result) throw new Error('Briand’s service worker could not be registered. Reload to retry.');
    registration = result;
    const abort = new AbortController();
    const pageHidden = () => abort.abort();
    window.addEventListener('pagehide', pageHidden, { once: true });
    onStage?.('Preparing browser storage…');
    try {
      await prepareBrowser(result, { signal: abort.signal, timeoutMs: 20_000 });
    } finally {
      window.removeEventListener('pagehide', pageHidden);
    }
    void requestPersistentStorage();
    if (result.waiting) publish({ available: true, updating: false });
    // This only discovers updates; activation still requires explicit approval.
    const interval = setInterval(
      () => {
        void result.update().catch(() => {});
      },
      60 * 60 * 1000,
    );
    let lastVisibleCheck = 0;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastVisibleCheck < 10 * 60 * 1000) return;
      lastVisibleCheck = Date.now();
      void result.update().catch(() => {});
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener(
      'pagehide',
      () => {
        clearInterval(interval);
        document.removeEventListener('visibilitychange', onVisible);
      },
      { once: true },
    );
    return result;
  })());
}
