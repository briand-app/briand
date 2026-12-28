/// <reference lib="webworker" />
import { activatePolyfills, clearDrlCache } from '@enbox/browser';
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { savePendingShare } from './share-target';
import { resolveNotificationClickMode, resolveNotificationClickUrl } from './sw-navigation';

declare let self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<{ url: string; revision: string | null }> };

// Only deploy-time static assets enter this cache. Inference, wallet responses,
// DWN RPC, and authenticated user data have no runtime caching strategy.
if (import.meta.env.PROD) {
  precacheAndRoute(self.__WB_MANIFEST);
  cleanupOutdatedCaches();
  const reserved =
    /^\/(?:api|auth|connect|oauth|mcp|wallet\/connect|dwn|drl|assets|admin|robots\.txt|\.well-known)(?:\/|$)|^\/admin\.html$/i;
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

// Intercept same-origin PWA Share Target POSTs locally (never uploading raw
// shared files to a web server) and hand them to the app via IndexedDB.
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'POST' || url.origin !== self.location.origin || url.pathname !== '/share-target') {
    return;
  }
  event.respondWith(
    (async () => {
      try {
        const formData = await event.request.formData();
        const title = typeof formData.get('title') === 'string' ? String(formData.get('title')) : undefined;
        const text = typeof formData.get('text') === 'string' ? String(formData.get('text')) : undefined;
        const sharedUrl = typeof formData.get('url') === 'string' ? String(formData.get('url')) : undefined;
        const files = formData
          .getAll('files')
          .filter((entry): entry is File => entry instanceof File && entry.size > 0)
          .map(file => ({ name: file.name, type: file.type, lastModified: file.lastModified, blob: file }));
        const shareId = await savePendingShare({ title, text, url: sharedUrl, files });
        return Response.redirect(`/?share=${encodeURIComponent(shareId)}`, 303);
      } catch {
        return Response.redirect('/?share_retry=1', 303);
      }
    })(),
  );
});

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

const CONFIDENTIAL_SW_HOST_RE = /^(?:[a-z0-9-]+\.)?private\.briand\.app$/i;
const isConfidentialSw =
  import.meta.env.VITE_CONFIDENTIAL_MODE === '1' ||
  import.meta.env.VITE_CONFIDENTIAL_MODE === 'true' ||
  CONFIDENTIAL_SW_HOST_RE.test(self.location.hostname);

function setSwAppBadge(): Promise<void> {
  const nav = self.navigator as Navigator & { setAppBadge?: (count?: number) => Promise<void> };
  if (typeof nav.setAppBadge !== 'function') return Promise.resolve();
  return nav.setAppBadge().catch(() => {});
}

self.addEventListener('push', event => {
  // In confidential mode, never render raw server-pushed payload content:
  // only display a generic wake ping so notifications carry zero private metadata.
  if (isConfidentialSw) {
    event.waitUntil(
      Promise.all([
        setSwAppBadge(),
        self.registration.showNotification('Private Briand', {
          body: 'Open Private Briand to check your update.',
          tag: 'briand-private-wake',
          icon: '/icon-192.png',
          badge: '/badge-96.png',
          data: { url: '/?view=activity' },
        }),
      ]),
    );
    return;
  }
  let title = 'Briand';
  let body = 'Open Briand to view this update.';
  let url = '/?view=activity';
  let tag = 'briand-update';
  try {
    const data = event.data?.json() as { title?: unknown; body?: unknown; url?: unknown; tag?: unknown } | undefined;
    if (typeof data?.title === 'string' && data.title.trim()) title = data.title.trim().slice(0, 80);
    if (typeof data?.body === 'string' && data.body.trim()) body = data.body.trim().slice(0, 180);
    if (typeof data?.url === 'string' && data.url.trim()) {
      const parsed = new URL(data.url, self.location.origin);
      if (parsed.origin === self.location.origin) url = parsed.toString();
    }
    if (typeof data?.tag === 'string' && data.tag.trim()) tag = data.tag.trim().slice(0, 80);
  } catch {
    const rawText = event.data?.text();
    if (rawText && rawText.trim()) body = rawText.trim().slice(0, 180);
  }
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
      const focusClient = async (client: WindowClient, allowPostMessage: boolean): Promise<boolean> => {
        if (new URL(client.url).origin !== self.location.origin) return false;
        const mode = resolveNotificationClickMode({
          isConfidential: isConfidentialSw,
          clientSupportsNavigate: 'navigate' in client,
        });
        if (mode === 'postMessage' && !allowPostMessage) return false;
        try {
          await client.focus();
        } catch {
          return false;
        }
        if (mode === 'postMessage') {
          // Navigate in-place so tapping a wake notification keeps the live attested enclave session open.
          client.postMessage({ type: 'briand:navigate', url: targetUrl });
        } else if (mode === 'navigate') {
          try {
            await client.navigate(targetUrl);
          } catch {
            /* Ignore cross-state navigation errors. */
          }
        }
        return true;
      };

      const controlled = await self.clients.matchAll({ type: 'window', includeUncontrolled: false });
      const triedIds = new Set<string>();
      for (const client of controlled) {
        triedIds.add(client.id);
        if (await focusClient(client, true)) return;
      }
      if (!isConfidentialSw) {
        const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of allClients) {
          if (triedIds.has(client.id)) continue;
          if (await focusClient(client, false)) return;
        }
      }
      return self.clients.openWindow(targetUrl);
    })(),
  );
});
