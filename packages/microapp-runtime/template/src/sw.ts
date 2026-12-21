/// <reference lib="webworker" />
import { activatePolyfills, clearDrlCache } from '@enbox/browser';

declare const self: ServiceWorkerGlobalScope;
declare const SHELL_REVISION: string;
declare const SHELL_FILES: string[];

// Enbox intercepts DRLs and claims the first page on activation. Caching a DRL
// requires explicit opt-in; personal DWN responses must stay out of this cache.
activatePolyfills();

const scope = self.registration.scope;
const prefix = 'enbox-app-shell:' + scope + ':';
const cacheName = prefix + SHELL_REVISION;
const shell = new Set(SHELL_FILES.map(path => new URL(path, scope).href));
self.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(cacheName);
      await cache.addAll([...shell].map(url => new Request(url, { cache: 'reload', credentials: 'omit' })));
    })(),
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      await clearDrlCache();
      for (const key of await caches.keys()) {
        if (key.startsWith(prefix) && key !== cacheName) await caches.delete(key);
      }
    })(),
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has('Authorization')) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const entry =
    request.mode === 'navigate' &&
    (url.pathname === new URL(scope).pathname || url.pathname === new URL('index.html', scope).pathname)
      ? scope
      : url.href;
  if (shell.has(entry)) {
    event.respondWith((async () => (await (await caches.open(cacheName)).match(entry)) ?? fetch(request))());
  }
});
