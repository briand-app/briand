import { useEffect, useRef, useState } from 'react';
import { Bell, LoaderCircle, Trash2 } from 'lucide-react';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
  type PushSubscriptionPublic,
} from '@briand/shared/routines';
import { browserData } from '../enbox-client';
import {
  fetchPushConfig,
  getPushPermissionState,
  isWebPushSupported,
  sendTestPush,
  subscribeToWebPush,
  unsubscribePushDevice,
  updateNotificationPreferences,
} from '../push-client';
import { errorText } from '../shared/ui';

const NOTIFICATION_TOGGLES = [
  ['pushEnabled', 'Allow push notifications'],
  ['notifyRoutineBriefing', 'Scheduled briefings'],
  ['notifyWatchAlert', 'Condition watch alerts'],
  ['notifyJobNeedsYou', 'Requests waiting for your approval'],
  ['notifyAppReady', 'Finished app builds'],
] as const;

export function NotificationsSection({
  connected,
  ownerDid,
  needsRenewal,
  tenantInactive,
}: {
  connected: boolean;
  ownerDid?: string;
  needsRenewal: boolean;
  tenantInactive: boolean;
}) {
  const [pushVapidKey, setPushVapidKey] = useState('');
  const [pushPrefs, setPushPrefs] = useState<NotificationPreferences>({ ...DEFAULT_NOTIFICATION_PREFERENCES });
  const [pushSubs, setPushSubs] = useState<PushSubscriptionPublic[]>([]);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushNotice, setPushNotice] = useState('');
  const [pushError, setPushError] = useState('');

  const mountedRef = useRef(true);
  const ownerRef = useRef(ownerDid);
  ownerRef.current = ownerDid;
  const loadGenRef = useRef(0);
  const prefsGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadGenRef.current++;
      prefsGenRef.current++;
    };
  }, []);

  useEffect(() => {
    const gen = ++loadGenRef.current;
    prefsGenRef.current++;
    setPushVapidKey('');
    setPushPrefs({ ...DEFAULT_NOTIFICATION_PREFERENCES });
    setPushSubs([]);
    setPushBusy(false);
    setPushNotice('');
    setPushError('');
    if (!connected || !ownerDid || needsRenewal || tenantInactive) return;
    let active = true;
    const expected = ownerDid;
    void fetchPushConfig()
      .then(res => {
        if (
          !active ||
          !mountedRef.current ||
          loadGenRef.current !== gen ||
          ownerRef.current !== expected ||
          browserData.getSnapshot().did !== expected
        ) {
          return;
        }
        setPushVapidKey(res.vapidPublicKey);
        setPushPrefs(res.preferences);
        setPushSubs(res.subscriptions);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [connected, ownerDid, needsRenewal, tenantInactive]);

  return (
    <div className="settings-section settings-section-grid">
      <div className="settings-section-label">
        <h2>
          <Bell size={17} /> Notifications
        </h2>
        <p>Browser and PWA alerts for briefings, watches, and requests waiting on you.</p>
      </div>
      <div className="settings-body">
        {!connected ? (
          <p className="field-hint">Connect your wallet to manage push notifications.</p>
        ) : !isWebPushSupported() ? (
          <p className="field-hint">
            This browser does not support Web Push notifications. Routines will still post briefings inside your Inbox.
          </p>
        ) : (
          <>
            {pushError && <p className="inline-error">{pushError}</p>}
            {pushNotice && <p className="field-hint">{pushNotice}</p>}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <button
                type="button"
                className="button secondary small"
                disabled={pushBusy || !pushVapidKey || getPushPermissionState() === 'denied'}
                onClick={async () => {
                  const expected = ownerDid;
                  if (!expected || browserData.getSnapshot().did !== expected) return;
                  const isSameOwner = () =>
                    mountedRef.current && ownerRef.current === expected && browserData.getSnapshot().did === expected;
                  setPushBusy(true);
                  setPushError('');
                  setPushNotice('');
                  try {
                    const sub = await subscribeToWebPush(pushVapidKey);
                    if (!isSameOwner()) return;
                    setPushSubs(prev => (prev.some(s => s.id === sub.id) ? prev : [sub, ...prev]));
                    setPushNotice('This device is now subscribed to Briand notifications.');
                  } catch (err) {
                    if (isSameOwner()) setPushError(errorText(err));
                  } finally {
                    if (mountedRef.current && ownerRef.current === expected) setPushBusy(false);
                  }
                }}
              >
                {pushBusy ? <LoaderCircle size={13} className="spin" /> : <Bell size={13} />}
                Enable on this device
              </button>
              {pushSubs.length > 0 && (
                <button
                  type="button"
                  className="button secondary small"
                  disabled={pushBusy}
                  onClick={async () => {
                    const expected = ownerDid;
                    if (!expected || browserData.getSnapshot().did !== expected) return;
                    const isSameOwner = () =>
                      mountedRef.current && ownerRef.current === expected && browserData.getSnapshot().did === expected;
                    setPushBusy(true);
                    setPushError('');
                    setPushNotice('');
                    try {
                      const res = await sendTestPush();
                      if (!isSameOwner()) return;
                      setPushNotice(
                        res.delivered > 0 ? 'Test notification sent.' : 'No devices accepted the test notification.',
                      );
                    } catch (err) {
                      if (isSameOwner()) setPushError(errorText(err));
                    } finally {
                      if (mountedRef.current && ownerRef.current === expected) setPushBusy(false);
                    }
                  }}
                >
                  Send test
                </button>
              )}
            </div>
            {getPushPermissionState() === 'denied' && (
              <p className="field-hint">Notifications are blocked in your browser settings for this site.</p>
            )}
            <div className="field" style={{ marginTop: 14, display: 'grid', gap: 8 }}>
              {NOTIFICATION_TOGGLES.map(([key, label]) => (
                <label className="background-check" key={key}>
                  <input
                    type="checkbox"
                    checked={pushPrefs[key]}
                    disabled={pushBusy || (key !== 'pushEnabled' && !pushPrefs.pushEnabled)}
                    onChange={async event => {
                      const expected = ownerDid;
                      if (!expected || browserData.getSnapshot().did !== expected) return;
                      const gen = ++prefsGenRef.current;
                      const isCurrent = () =>
                        mountedRef.current &&
                        prefsGenRef.current === gen &&
                        ownerRef.current === expected &&
                        browserData.getSnapshot().did === expected;
                      const checked = event.target.checked;
                      const next = { ...pushPrefs, [key]: checked };
                      setPushPrefs(next);
                      setPushError('');
                      try {
                        const saved = await updateNotificationPreferences({ [key]: checked });
                        if (isCurrent()) setPushPrefs(saved);
                      } catch (err) {
                        if (isCurrent()) setPushError(errorText(err));
                      }
                    }}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
            {pushSubs.length > 0 && (
              <ul className="settings-push-list">
                {pushSubs.map(sub => (
                  <li className="settings-push-item" key={sub.id}>
                    <div>
                      <strong>{sub.label}</strong>
                      <small>
                        {sub.endpointHost}
                        {sub.lastDeliveredAt ? ` · Last sent ${new Date(sub.lastDeliveredAt).toLocaleString()}` : ''}
                      </small>
                    </div>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Remove ${sub.label}`}
                      disabled={pushBusy}
                      onClick={async () => {
                        const expected = ownerDid;
                        if (!expected || browserData.getSnapshot().did !== expected) return;
                        const isSameOwner = () =>
                          mountedRef.current &&
                          ownerRef.current === expected &&
                          browserData.getSnapshot().did === expected;
                        setPushBusy(true);
                        setPushError('');
                        try {
                          await unsubscribePushDevice(sub.id, sub.endpointHost);
                          if (!isSameOwner()) return;
                          setPushSubs(prev => prev.filter(s => s.id !== sub.id));
                        } catch (err) {
                          if (isSameOwner()) setPushError(errorText(err));
                        } finally {
                          if (mountedRef.current && ownerRef.current === expected) setPushBusy(false);
                        }
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
  );
}
