import { useEffect, useRef, useState } from 'react';
import { Bell, Download, LoaderCircle, Trash2 } from 'lucide-react';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
  type PushSubscriptionPublic,
} from '@briand/shared/routines';
import { browserData } from '../enbox';
import { isConfidentialMode } from '../confidential/config';
import { useKeyLockerLiveStatus } from '../confidential/KeyLockerSettingsSection';
import {
  getPushPermissionState,
  isWebPushSupported,
  loadPushConfigWithFocusRetry,
  sendTestPush,
  subscribeToWebPush,
  unsubscribePushDevice,
  updateNotificationPreferences,
} from '../push-client';
import { usePwaInstall } from '../pwa';
import { errorText } from '../shared/ui';

const NOTIFICATION_TOGGLES = [
  ['pushEnabled', 'Allow push notifications'],
  ['notifyRoutineBriefing', 'Scheduled briefings'],
  ['notifyWatchAlert', 'Changes you’re watching'],
  ['notifyJobNeedsYou', 'Requests waiting for your approval'],
  ['notifyAppReady', 'When an app is ready'],
] as const;

export function NotificationsSection({
  connected,
  ownerDid,
  needsRenewal,
  tenantInactive,
  keyLockerReady,
}: {
  connected: boolean;
  ownerDid?: string;
  needsRenewal: boolean;
  tenantInactive: boolean;
  keyLockerReady?: boolean;
}) {
  const [pushVapidKey, setPushVapidKey] = useState('');
  const [pushPrefs, setPushPrefs] = useState<NotificationPreferences>({ ...DEFAULT_NOTIFICATION_PREFERENCES });
  const [pushSubs, setPushSubs] = useState<PushSubscriptionPublic[]>([]);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushNotice, setPushNotice] = useState('');
  const [pushError, setPushError] = useState('');
  const pwa = usePwaInstall();
  const {
    optOut: keyLockerOptedOut,
    needsReenroll: keyLockerNeedsReenroll,
    sessionReady: confidentialSessionOpen,
  } = useKeyLockerLiveStatus(ownerDid, keyLockerReady);
  const confidentialSessionReady = !isConfidentialMode() || confidentialSessionOpen;

  const prefsGenRef = useRef(0);

  useEffect(() => {
    if (!connected || !ownerDid || needsRenewal || tenantInactive || !confidentialSessionReady) return;
    return loadPushConfigWithFocusRetry({
      isCurrentOwner: () => browserData.getSnapshot().did === ownerDid,
      onLoaded: cfg => {
        setPushVapidKey(cfg.vapidPublicKey);
        setPushPrefs(cfg.preferences);
        setPushSubs(cfg.subscriptions);
      },
    });
  }, [connected, ownerDid, needsRenewal, tenantInactive, confidentialSessionReady]);

  async function runPushAction(work: () => Promise<void>, clearNotice = true) {
    if (!ownerDid || browserData.getSnapshot().did !== ownerDid) return;
    setPushBusy(true);
    setPushError('');
    if (clearNotice) setPushNotice('');
    try {
      await work();
    } catch (err) {
      if (browserData.getSnapshot().did === ownerDid) setPushError(errorText(err));
    } finally {
      setPushBusy(false);
    }
  }

  return (
    <div className="settings-section settings-section-grid">
      <div className="settings-section-label">
        <h2>
          <Bell size={17} /> Notifications
        </h2>
        <p>Choose when Briand can send alerts to your devices.</p>
      </div>
      <div className="settings-body">
        {!connected ? (
          <p className="field-hint">Connect your wallet to manage push notifications.</p>
        ) : !isWebPushSupported() ? (
          <>
            <p className="field-hint">
              {pwa.isIosSafari
                ? 'On iPhone and iPad, tap Share → Add to Home Screen, then reopen Briand from your Home Screen to enable push notifications.'
                : 'This browser can’t show notifications. You’ll still find briefings in your Inbox.'}
            </p>
            {pwa.canPrompt && (
              <button
                type="button"
                className="button secondary small"
                disabled={pwa.installing}
                onClick={() => void pwa.promptInstall()}
              >
                <Download size={13} /> Install app
              </button>
            )}
          </>
        ) : (
          <>
            {isConfidentialMode() && keyLockerOptedOut ? (
              <p className="field-hint" data-testid="notifications-key-locker-paused">
                Background wakes are paused (zero-storage opt-out is enabled). Overnight routine briefings and
                background alerts will only fire while a Private Briand tab is open.
              </p>
            ) : isConfidentialMode() && keyLockerNeedsReenroll ? (
              <p className="inline-warning" role="status" data-testid="notifications-key-locker-reset">
                Background wakes were turned off (Key Locker restarted or your permission expired). Re-enable background
                wakes below to resume overnight routine alerts.
              </p>
            ) : null}
            {pushError && <p className="inline-error">{pushError}</p>}
            {pushNotice && <p className="field-hint">{pushNotice}</p>}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {pwa.canPrompt && (
                <button
                  type="button"
                  className="button secondary small"
                  disabled={pwa.installing}
                  onClick={() => void pwa.promptInstall()}
                >
                  <Download size={13} /> Install app
                </button>
              )}
              <button
                type="button"
                className="button secondary small"
                disabled={pushBusy || !pushVapidKey || getPushPermissionState() === 'denied'}
                onClick={() =>
                  void runPushAction(async () => {
                    const sub = await subscribeToWebPush(pushVapidKey);
                    if (browserData.getSnapshot().did !== ownerDid) return;
                    setPushSubs(prev => (prev.some(s => s.id === sub.id) ? prev : [sub, ...prev]));
                    setPushNotice('This device is now subscribed to Briand notifications.');
                  })
                }
              >
                {pushBusy ? <LoaderCircle size={13} className="spin" /> : <Bell size={13} />}
                Enable on this device
              </button>
              {pushSubs.length > 0 && (
                <button
                  type="button"
                  className="button secondary small"
                  disabled={pushBusy}
                  onClick={() =>
                    void runPushAction(async () => {
                      const res = await sendTestPush();
                      if (browserData.getSnapshot().did !== ownerDid) return;
                      setPushNotice(
                        res.delivered > 0 ? 'Test notification sent.' : 'No devices accepted the test notification.',
                      );
                    })
                  }
                >
                  Send test
                </button>
              )}
            </div>
            {getPushPermissionState() === 'denied' && (
              <p className="field-hint">Notifications are blocked in your browser settings for this site.</p>
            )}
            <div className="notification-options">
              {NOTIFICATION_TOGGLES.map(([key, label]) => (
                <label className="background-check" key={key}>
                  <input
                    type="checkbox"
                    checked={pushPrefs[key]}
                    disabled={pushBusy || (key !== 'pushEnabled' && !pushPrefs.pushEnabled)}
                    onChange={async event => {
                      if (!ownerDid || browserData.getSnapshot().did !== ownerDid) return;
                      const gen = ++prefsGenRef.current;
                      const isCurrent = () => prefsGenRef.current === gen && browserData.getSnapshot().did === ownerDid;
                      const checked = event.target.checked;
                      setPushPrefs({ ...pushPrefs, [key]: checked });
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
                      onClick={() =>
                        void runPushAction(async () => {
                          await unsubscribePushDevice(sub.id);
                          if (browserData.getSnapshot().did !== ownerDid) return;
                          setPushSubs(prev => prev.filter(s => s.id !== sub.id));
                        }, false)
                      }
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
