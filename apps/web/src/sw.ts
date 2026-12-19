/// <reference lib="webworker" />
import { activatePolyfills, clearDrlCache } from '@enbox/browser';
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';

declare let self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<{ url: string; revision: string | null }> };

// Only deploy-time static assets enter this cache. Inference, wallet responses,
// DWN RPC, and authenticated user data have no runtime caching strategy.
if (import.meta.env.PROD) {
  precacheAndRoute(self.__WB_MANIFEST);
  cleanupOutdatedCaches();
  const reserved = /^\/(?:api|auth|connect|dwn|drl|assets|admin|robots\.txt|\.well-known)(?:\/|$)|^\/admin\.html$/i;
  const appShellHandler = createHandlerBoundToURL('index.html');
  registerRoute(
    ({ request, url }) => request.mode === 'navigate' && url.origin === self.location.origin && !reserved.test(url.pathname),
    async options => {
      try {
        const res = await appShellHandler(options);
        if (res && res.ok && !res.redirected) return res;
      } catch {
        // Fall back to direct network navigation below.
      }
      return fetch(options.request);
    },
  );
}

// Enbox owns DRL fetch interception and clients.claim() during activation.
// Omit onCacheCheck: private record/DRL responses are never opted into caching.
activatePolyfills();

self.addEventListener('activate', event => {
  // Do not adopt DRL response caches from another app revision/profile. This
  // removes only the SDK's HTTP response cache, never wallet or DWN IndexedDB.
  event.waitUntil(clearDrlCache());
});

self.addEventListener('message', event => {
  // Application code sends this only after explicit approval and pending-work
  // checks. Initial install naturally activates; updates otherwise remain waiting.
  if (event.data?.type === 'SKIP_WAITING') event.waitUntil(self.skipWaiting());
});
