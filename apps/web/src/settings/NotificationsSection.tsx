import { useEffect, useState } from 'react';
import { Bell, LoaderCircle, Trash2 } from 'lucide-react';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
  type PushSubscriptionPublic,
} from '@briand/shared/routines';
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

  useEffect(() => {
    if (!connected || !ownerDid || needsRenewal || tenantInactive) return;
    let active = true;
    void fetchPushConfig()
      .then(res => {
        if (!active) return;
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
                  setPushBusy(true);
                  setPushError('');
                  setPushNotice('');
                  try {
                    const sub = await subscribeToWebPush(pushVapidKey);
                    setPushSubs(prev => (prev.some(s => s.id === sub.id) ? prev : [sub, ...prev]));
                    setPushNotice('This device is now subscribed to Briand notifications.');
                  } catch (err) {
                    setPushError(errorText(err));
                  } finally {
                    setPushBusy(false);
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
                    setPushBusy(true);
                    setPushError('');
                    setPushNotice('');
                    try {
                      const res = await sendTestPush();
                      setPushNotice(
                        res.delivered > 0 ? 'Test notification sent.' : 'No devices accepted the test notification.',
                      );
                    } catch (err) {
                      setPushError(errorText(err));
                    } finally {
                      setPushBusy(false);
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
                      const next = { ...pushPrefs, [key]: event.target.checked };
                      setPushPrefs(next);
                      setPushError('');
                      try {
                        const saved = await updateNotificationPreferences({ [key]: event.target.checked });
                        setPushPrefs(saved);
                      } catch (err) {
                        setPushError(errorText(err));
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
                        setPushBusy(true);
                        setPushError('');
                        try {
                          await unsubscribePushDevice(sub.id, sub.endpointHost);
                          setPushSubs(prev => prev.filter(s => s.id !== sub.id));
                        } catch (err) {
                          setPushError(errorText(err));
                        } finally {
                          setPushBusy(false);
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
