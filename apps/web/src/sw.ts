/// <reference lib="webworker" />
import { activatePolyfills, clearDrlCache } from '@enbox/browser';
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { resolveNotificationClickMode, resolveNotificationClickUrl } from './sw-navigation';

declare let self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<{ url: string; revision: string | null }> };

// Only deploy-time static assets enter this cache. Inference, wallet responses,
// DWN RPC, and authenticated user data have no runtime caching strategy.
if (import.meta.env.PROD) {
  precacheAndRoute(self.__WB_MANIFEST);
  cleanupOutdatedCaches();
  const reserved = /^\/(?:api|auth|connect|oauth|mcp|wallet\/connect|dwn|drl|assets|robots\.txt|\.well-known)(?:\/|$)/i;
  const appShellHandler = createHandlerBoundToURL('index.html');
  registerRoute(
    ({ request, url }) =>
      request.mode === 'navigate' && url.origin === self.location.origin && !reserved.test(url.pathname),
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

function setSwAppBadge(): Promise<void> {
  const nav = self.navigator as Navigator & { setAppBadge?: (count?: number) => Promise<void> };
  if (typeof nav.setAppBadge !== 'function') return Promise.resolve();
  return nav.setAppBadge().catch(() => {});
}

self.addEventListener('push', event => {
  // Never render raw server-pushed payload content:
  // only display a generic wake ping so notifications carry zero private metadata.
  const title = 'Private Briand';
  const body = 'Open Private Briand to check your update.';
  const url = '/?view=activity';
  const tag = 'briand-private-wake';
  event.waitUntil(
    Promise.all([
      setSwAppBadge(),
      self.registration.showNotification(title, {
        body,
        tag,
        icon: '/icon-192.png',
        badge: '/badge-96.png',
        data: { url },
      }),
    ]),
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetUrl = resolveNotificationClickUrl(event.notification.data?.url, self.location.origin);
  event.waitUntil(
    (async () => {
      const focusClient = async (client: WindowClient): Promise<boolean> => {
        if (new URL(client.url).origin !== self.location.origin) return false;
        const mode = resolveNotificationClickMode();
        try {
          await client.focus();
        } catch {
          return false;
        }
        if (mode === 'postMessage') {
          // Navigate in-place so tapping a wake notification keeps the live attested enclave session open.
          client.postMessage({ type: 'briand:navigate', url: targetUrl });
        }
        return true;
      };

      const controlled = await self.clients.matchAll({ type: 'window', includeUncontrolled: false });
      for (const client of controlled) {
        if (await focusClient(client)) return;
      }
      return self.clients.openWindow(targetUrl);
    })(),
  );
});
