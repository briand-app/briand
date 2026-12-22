import { createHmac } from 'node:crypto';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  MAX_PUSH_SUBSCRIPTIONS_PER_OWNER,
  type NotificationPreferences,
  type PushSubscriptionPublic,
} from '@briand/shared/routines';
import {
  BackgroundJobError,
  boundedText,
  iso,
  type JobLedgerContext,
  type JobRow,
  type StoredPushSubscription,
} from './types.js';

function pushEndpointHash(key: Buffer, owner: string, endpoint: string): string {
  return createHmac('sha256', key).update(`push\0${owner}\0${endpoint}`).digest('hex');
}

export function listPushSubscriptions(ctx: JobLedgerContext, owner: string): StoredPushSubscription[] {
  const rows = ctx.db
    .prepare('SELECT * FROM background_push_subscriptions WHERE owner_did=? ORDER BY created_at DESC, id DESC')
    .all(owner) as JobRow[];
  return rows.map(row => ctx.unseal(owner, row.id, 'push-sub', row.payload) as StoredPushSubscription);
}

export function listPublicPushSubscriptions(ctx: JobLedgerContext, owner: string): PushSubscriptionPublic[] {
  return listPushSubscriptions(ctx, owner).map(sub => ({
    id: sub.id,
    label: sub.label,
    endpointHost: sub.endpointHost,
    createdAt: sub.createdAt,
    ...(sub.lastDeliveredAt ? { lastDeliveredAt: sub.lastDeliveredAt } : {}),
    ...(sub.lastError ? { lastError: sub.lastError } : {}),
  }));
}

export function upsertPushSubscription(
  ctx: JobLedgerContext,
  owner: string,
  sub: {
    id: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    label: string;
    endpointHost: string;
  },
): PushSubscriptionPublic {
  boundedText(owner, 'owner', 2048);
  boundedText(sub.endpoint, 'push endpoint', 2048);
  const endpointHash = pushEndpointHash(ctx.key, owner, sub.endpoint);
  return ctx.transaction(() => {
    const existing = ctx.db
      .prepare('SELECT id, created_at FROM background_push_subscriptions WHERE owner_did=? AND endpoint_hash=?')
      .get(owner, endpointHash) as { id: string; created_at: number } | undefined;
    const now = ctx.now();
    const id = existing?.id ?? sub.id;
    const createdMs = existing?.created_at ?? now;
    if (!existing) {
      const countRow = ctx.db
        .prepare('SELECT COUNT(*) AS count FROM background_push_subscriptions WHERE owner_did=?')
        .get(owner) as { count: number };
      if (Number(countRow.count) >= MAX_PUSH_SUBSCRIPTIONS_PER_OWNER) {
        throw new BackgroundJobError(
          `You can register up to ${MAX_PUSH_SUBSCRIPTIONS_PER_OWNER} notification devices. Remove an old device first.`,
          'PUSH_SUBSCRIPTION_LIMIT',
          409,
        );
      }
    }
    const stored: StoredPushSubscription = {
      id,
      endpoint: sub.endpoint,
      p256dh: sub.p256dh,
      auth: sub.auth,
      label: sub.label.slice(0, 80) || 'Browser device',
      endpointHost: sub.endpointHost.slice(0, 120),
      createdAt: iso(createdMs),
    };
    ctx.db
      .prepare(
        `INSERT INTO background_push_subscriptions(id, owner_did, endpoint_hash, payload, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_did, endpoint_hash) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`,
      )
      .run(id, owner, endpointHash, ctx.seal(owner, id, 'push-sub', stored), createdMs, now);
    return {
      id: stored.id,
      label: stored.label,
      endpointHost: stored.endpointHost,
      createdAt: stored.createdAt,
    };
  });
}

export function updatePushSubscriptionDelivery(
  ctx: JobLedgerContext,
  owner: string,
  id: string,
  update: { lastDeliveredAt?: string; lastError?: string | null },
): void {
  ctx.transaction(() => {
    const row = ctx.db
      .prepare('SELECT * FROM background_push_subscriptions WHERE owner_did=? AND id=?')
      .get(owner, id) as JobRow | undefined;
    if (!row) return;
    const current = ctx.unseal(owner, row.id, 'push-sub', row.payload);
    const next = {
      ...current,
      ...(update.lastDeliveredAt ? { lastDeliveredAt: update.lastDeliveredAt } : {}),
    };
    if (update.lastError === null) delete next.lastError;
    else if (typeof update.lastError === 'string') next.lastError = update.lastError.slice(0, 160);
    ctx.db
      .prepare('UPDATE background_push_subscriptions SET payload=?, updated_at=? WHERE owner_did=? AND id=?')
      .run(ctx.seal(owner, id, 'push-sub', next), ctx.now(), owner, id);
  });
}

export function deletePushSubscription(ctx: JobLedgerContext, owner: string, id: string): boolean {
  const res = ctx.db.prepare('DELETE FROM background_push_subscriptions WHERE owner_did=? AND id=?').run(owner, id);
  return Number(res.changes ?? 0) > 0;
}

export function getNotificationPreferences(ctx: JobLedgerContext, owner: string): NotificationPreferences {
  const row = ctx.db.prepare('SELECT payload FROM background_notification_prefs WHERE owner_did=?').get(owner) as
    | { payload: string }
    | undefined;
  if (!row) return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  const stored = ctx.unseal(owner, 'notification-prefs', 'prefs', row.payload) as Partial<NotificationPreferences>;
  return {
    pushEnabled:
      typeof stored?.pushEnabled === 'boolean' ? stored.pushEnabled : DEFAULT_NOTIFICATION_PREFERENCES.pushEnabled,
    notifyRoutineBriefing:
      typeof stored?.notifyRoutineBriefing === 'boolean'
        ? stored.notifyRoutineBriefing
        : DEFAULT_NOTIFICATION_PREFERENCES.notifyRoutineBriefing,
    notifyWatchAlert:
      typeof stored?.notifyWatchAlert === 'boolean'
        ? stored.notifyWatchAlert
        : DEFAULT_NOTIFICATION_PREFERENCES.notifyWatchAlert,
    notifyJobNeedsYou:
      typeof stored?.notifyJobNeedsYou === 'boolean'
        ? stored.notifyJobNeedsYou
        : DEFAULT_NOTIFICATION_PREFERENCES.notifyJobNeedsYou,
    notifyAppReady:
      typeof stored?.notifyAppReady === 'boolean'
        ? stored.notifyAppReady
        : DEFAULT_NOTIFICATION_PREFERENCES.notifyAppReady,
  };
}

export function setNotificationPreferences(
  ctx: JobLedgerContext,
  owner: string,
  patch: Partial<NotificationPreferences>,
): NotificationPreferences {
  boundedText(owner, 'owner', 2048);
  return ctx.transaction(() => {
    const current = getNotificationPreferences(ctx, owner);
    const next: NotificationPreferences = {
      pushEnabled: typeof patch.pushEnabled === 'boolean' ? patch.pushEnabled : current.pushEnabled,
      notifyRoutineBriefing:
        typeof patch.notifyRoutineBriefing === 'boolean' ? patch.notifyRoutineBriefing : current.notifyRoutineBriefing,
      notifyWatchAlert: typeof patch.notifyWatchAlert === 'boolean' ? patch.notifyWatchAlert : current.notifyWatchAlert,
      notifyJobNeedsYou:
        typeof patch.notifyJobNeedsYou === 'boolean' ? patch.notifyJobNeedsYou : current.notifyJobNeedsYou,
      notifyAppReady: typeof patch.notifyAppReady === 'boolean' ? patch.notifyAppReady : current.notifyAppReady,
    };
    ctx.db
      .prepare(
        `INSERT INTO background_notification_prefs(owner_did, payload, updated_at) VALUES(?, ?, ?)
         ON CONFLICT(owner_did) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at`,
      )
      .run(owner, ctx.seal(owner, 'notification-prefs', 'prefs', next), ctx.now());
    return next;
  });
}
