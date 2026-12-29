import { fromBase64Url, toBase64Url } from '@briand/shared/capability-contract';
import type { NotificationPreferences, PushSubscriptionPublic } from '@briand/shared/routines';
import { backgroundApi } from './background-client';

export interface PushConfigResponse {
  vapidPublicKey: string;
  preferences: NotificationPreferences;
  subscriptions: PushSubscriptionPublic[];
}

export function isWebPushSupported(): boolean {
  return (
    typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  );
}

export function getPushPermissionState(): NotificationPermission | 'unsupported' {
  if (!isWebPushSupported()) return 'unsupported';
  return Notification.permission;
}

function deviceLabel(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const os = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac/.test(ua)
        ? 'Mac'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux/.test(ua)
            ? 'Linux'
            : 'Device';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Chrome\//.test(ua)
      ? 'Chrome'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser';
  return `${browser} on ${os}`;
}

export async function fetchPushConfig(): Promise<PushConfigResponse> {
  return backgroundApi<PushConfigResponse>('/push/config');
}

export function loadPushConfigWithFocusRetry(options: {
  isCurrentOwner: () => boolean;
  onLoaded: (cfg: PushConfigResponse) => void;
}): () => void {
  let active = true;
  let loaded = false;
  let inFlight = false;
  const cleanupListeners = () => {
    if (typeof window !== 'undefined') window.removeEventListener('focus', retryOnFocus);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', retryOnFocus);
  };
  const load = () => {
    if (!active || loaded || inFlight) return;
    inFlight = true;
    void fetchPushConfig()
      .then(cfg => {
        if (!active || !options.isCurrentOwner()) return;
        loaded = true;
        cleanupListeners();
        options.onLoaded(cfg);
      })
      .catch(() => {})
      .finally(() => {
        inFlight = false;
      });
  };
  const retryOnFocus = () => {
    if (loaded || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
    load();
  };
  if (typeof window !== 'undefined') window.addEventListener('focus', retryOnFocus);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', retryOnFocus);
  load();
  return () => {
    active = false;
    cleanupListeners();
  };
}

export async function getExistingPushSubscription(): Promise<PushSubscription | null> {
  if (!isWebPushSupported()) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

const PUSH_ENDPOINTS_KEY = 'briand:push-endpoints:v1';

function localPushEndpoint(id: string, set?: string): string | undefined {
  try {
    const parsed = JSON.parse(localStorage.getItem(PUSH_ENDPOINTS_KEY) || '{}');
    const map: Record<string, string> = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    if (set !== undefined) {
      map[id] = set;
      localStorage.setItem(PUSH_ENDPOINTS_KEY, JSON.stringify(Object.fromEntries(Object.entries(map).slice(-24))));
      return set;
    }
    const endpoint = typeof map[id] === 'string' && map[id] ? map[id] : undefined;
    if (id in map) {
      delete map[id];
      if (Object.keys(map).length) localStorage.setItem(PUSH_ENDPOINTS_KEY, JSON.stringify(map));
      else localStorage.removeItem(PUSH_ENDPOINTS_KEY);
    }
    return endpoint;
  } catch {
    return undefined;
  }
}

export async function subscribeToWebPush(vapidPublicKey: string): Promise<PushSubscriptionPublic> {
  if (!isWebPushSupported()) {
    throw new Error('This browser does not support Web Push notifications.');
  }
  const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('Notification permission was not granted.');
  }
  const reg = await navigator.serviceWorker.ready;
  const expectedKey = new Uint8Array(fromBase64Url(vapidPublicKey));
  let existing = await reg.pushManager.getSubscription();
  const curKey = existing?.options?.applicationServerKey;
  const curBytes = curKey
    ? ArrayBuffer.isView(curKey)
      ? new Uint8Array(curKey.buffer, curKey.byteOffset, curKey.byteLength)
      : new Uint8Array(curKey)
    : undefined;
  if (existing?.options && (!curBytes || toBase64Url(curBytes) !== toBase64Url(expectedKey))) {
    await existing.unsubscribe().catch(() => {});
    existing = null;
  }
  const sub =
    existing ??
    (await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: expectedKey,
    }));
  const rawP256dh = sub.getKey('p256dh');
  const rawAuth = sub.getKey('auth');
  const p256dh = rawP256dh ? toBase64Url(new Uint8Array(rawP256dh)) : '';
  const auth = rawAuth ? toBase64Url(new Uint8Array(rawAuth)) : '';
  if (!p256dh || !auth) {
    throw new Error('Your browser returned incomplete push subscription keys.');
  }
  const res = await backgroundApi<{ subscription: PushSubscriptionPublic }>('/push/subscribe', {
    method: 'POST',
    body: JSON.stringify({
      endpoint: sub.endpoint,
      keys: { p256dh, auth },
      label: deviceLabel(),
    }),
  });
  localPushEndpoint(res.subscription.id, sub.endpoint);
  return res.subscription;
}

export async function unsubscribePushDevice(subscriptionId: string, matchEndpoint?: string): Promise<void> {
  await backgroundApi(`/push/subscriptions/${encodeURIComponent(subscriptionId)}`, {
    method: 'DELETE',
  });
  const expectedEndpoint = matchEndpoint ?? localPushEndpoint(subscriptionId);
  if (!expectedEndpoint) return;
  try {
    const existing = await getExistingPushSubscription();
    if (existing && existing.endpoint === expectedEndpoint) {
      await existing.unsubscribe();
    }
  } catch {
    // Server deletion already succeeded.
  }
}

export async function updateNotificationPreferences(
  patch: Partial<NotificationPreferences>,
): Promise<NotificationPreferences> {
  const res = await backgroundApi<{ preferences: NotificationPreferences }>('/push/preferences', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
  return res.preferences;
}

export async function sendTestPush(): Promise<{ attempted: number; delivered: number; removed: number }> {
  return backgroundApi<{ attempted: number; delivered: number; removed: number }>('/push/test', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}
