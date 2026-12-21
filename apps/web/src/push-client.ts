import type { NotificationPreferences, PushSubscriptionPublic } from '@briand/shared/routines';
import { backgroundApi } from './background-client';

export interface PushConfigResponse {
  vapidPublicKey: string;
  preferences: NotificationPreferences;
  subscriptions: PushSubscriptionPublic[];
}

export function isWebPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export function getPushPermissionState(): NotificationPermission | 'unsupported' {
  if (!isWebPushSupported()) return 'unsupported';
  return Notification.permission;
}

function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

function arrayBufferToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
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
  const permission =
    Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('Notification permission was not granted.');
  }
  const reg = await navigator.serviceWorker.ready;
  const existing = await reg.pushManager.getSubscription();
  const sub =
    existing ??
    (await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(vapidPublicKey),
    }));
  const p256dh = arrayBufferToBase64Url(sub.getKey('p256dh'));
  const auth = arrayBufferToBase64Url(sub.getKey('auth'));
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
