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

export async function getExistingPushSubscription(): Promise<PushSubscription | null> {
  if (!isWebPushSupported()) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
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
  const existing = await reg.pushManager.getSubscription();
  const sub =
    existing ??
    (await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: new Uint8Array(fromBase64Url(vapidPublicKey)),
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
  return res.subscription;
}

export async function unsubscribePushDevice(subscriptionId: string, matchEndpointHost?: string): Promise<void> {
  await backgroundApi(`/push/subscriptions/${encodeURIComponent(subscriptionId)}`, {
    method: 'DELETE',
  });
  try {
    const existing = await getExistingPushSubscription();
    if (existing && (!matchEndpointHost || new URL(existing.endpoint).hostname === matchEndpointHost)) {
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
