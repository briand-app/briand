import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { LoaderCircle, LockKeyhole, RefreshCw, ShieldCheck, Trash2, X } from 'lucide-react';
import { browserBackground } from '../background-client';
import { browserData } from '../enbox';
import { getBuildFingerprint, isKeyLockerEnabled } from './config';
import {
  enrollKeyLocker,
  getCachedKeyLockerStatus,
  purgeKeyLockerBundle,
  readKeyLockerWasEnrolled,
  refreshKeyLockerStatus,
  setKeyLockerOptOutSealed,
  subscribeKeyLockerStatus,
  type KeyLockerOwnerStatus,
} from './key-locker-client';
import { confidentialTransport, readStoredKeyLockerOptOut, subscribeKeyLockerOptOut } from './transport';
import { errorText } from '../shared/ui';
import './confidential.css';

const FOCUS_RECHECK_MIN_INTERVAL_MS = 30_000;
const SESSION_DISMISS_PREFIX = 'briand:key-locker-prompt-dismissed:';
const dismissListeners = new Set<() => void>();

function notifyDismissListeners(): void {
  for (const listener of dismissListeners) listener();
}

export function readBackgroundPromptDismissed(ownerDid?: string): boolean {
  if (!ownerDid) return false;
  try {
    return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(`${SESSION_DISMISS_PREFIX}${ownerDid}`) === '1';
  } catch {
    return false;
  }
}

export function dismissBackgroundPromptForSession(ownerDid?: string): void {
  if (!ownerDid) return;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(`${SESSION_DISMISS_PREFIX}${ownerDid}`, '1');
    }
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  notifyDismissListeners();
}

function subscribeBackgroundPromptDismissed(listener: () => void): () => void {
  dismissListeners.add(listener);
  return () => dismissListeners.delete(listener);
}

export function useKeyLockerOptOut(ownerDid?: string, keyLockerReady?: boolean): boolean {
  const enabled = Boolean(keyLockerReady) || isKeyLockerEnabled();
  const readStored = () => (enabled ? readStoredKeyLockerOptOut(ownerDid) : false);
  const readLive = () => {
    if (!enabled) return false;
    const cached = getCachedKeyLockerStatus(ownerDid);
    return Boolean(cached?.available && cached.zeroStorageOptOut);
  };
  const storedOptOut = useSyncExternalStore(subscribeKeyLockerOptOut, readStored, readStored);
  const liveOptOut = useSyncExternalStore(subscribeKeyLockerStatus, readLive, readLive);
  return storedOptOut || liveOptOut;
}

/**
 * Reads live session-scoped Key Locker status and re-checks when the session connects/reconnects
 * or when the app regains focus (throttled to 30s) so long-open tabs notice Key Locker resets.
 */
export function useKeyLockerLiveStatus(
  ownerDid?: string,
  keyLockerReady?: boolean,
): {
  optOut: boolean;
  needsEnroll: boolean;
  needsReenroll: boolean;
  sessionReady: boolean;
  status: KeyLockerOwnerStatus | null;
  wasEnrolled: boolean;
} {
  const keyLockerEnabled = Boolean(keyLockerReady) || isKeyLockerEnabled();
  const optOut = useKeyLockerOptOut(ownerDid, keyLockerReady);
  const bgConnection = useSyncExternalStore(
    browserBackground.subscribe,
    browserBackground.getSnapshot,
    browserBackground.getSnapshot,
  );
  const sessionReady = Boolean(
    ownerDid &&
      ((bgConnection.phase === 'ready' && bgConnection.owner === ownerDid) ||
        confidentialTransport.isSessionOpen(ownerDid)),
  );
  const sessionId = sessionReady ? confidentialTransport.getActiveSessionId() : undefined;
  const status = useSyncExternalStore(
    subscribeKeyLockerStatus,
    () => getCachedKeyLockerStatus(ownerDid),
    () => getCachedKeyLockerStatus(ownerDid),
  );
  const wasEnrolled = useSyncExternalStore(
    subscribeKeyLockerStatus,
    () => readKeyLockerWasEnrolled(ownerDid),
    () => readKeyLockerWasEnrolled(ownerDid),
  );

  useEffect(() => {
    if (!keyLockerEnabled || !ownerDid || !sessionReady) return;
    if (!getCachedKeyLockerStatus(ownerDid)) {
      void refreshKeyLockerStatus(ownerDid);
    }
    const recheckOnFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refreshKeyLockerStatus(ownerDid, { minIntervalMs: FOCUS_RECHECK_MIN_INTERVAL_MS });
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', recheckOnFocus);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', recheckOnFocus);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', recheckOnFocus);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', recheckOnFocus);
      }
    };
  }, [keyLockerEnabled, ownerDid, sessionReady, sessionId]);

  const needsEnroll = Boolean(keyLockerEnabled && !optOut && status?.available && !status.enrolled);
  return {
    optOut,
    needsEnroll,
    needsReenroll: Boolean(needsEnroll && wasEnrolled),
    sessionReady,
    status,
    wasEnrolled,
  };
}

export function useKeyLockerEnrollAction(ownerDid?: string): {
  busy: boolean;
  error: string;
  enroll: () => Promise<boolean>;
} {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const enroll = useCallback(async (): Promise<boolean> => {
    if (!ownerDid) return false;
    setBusy(true);
    setError('');
    try {
      await enrollKeyLocker(ownerDid);
      return true;
    } catch (err) {
      if (!browserData.getSnapshot().did || browserData.getSnapshot().did === ownerDid) {
        setError(errorText(err));
      }
      return false;
    } finally {
      setBusy(false);
    }
  }, [ownerDid]);

  return { busy, error, enroll };
}

/**
 * Global topbar prompt for enabling or reconnecting background access on any tab.
 * Suppressed while the onboarding card is visible on the chat welcome screen so users never see duplicate prompts.
 */
export function BackgroundAccessTopbarBanner({
  ownerDid,
  keyLockerReady,
  suppressed = false,
}: {
  ownerDid?: string;
  keyLockerReady?: boolean;
  suppressed?: boolean;
}) {
  const { needsEnroll, needsReenroll } = useKeyLockerLiveStatus(ownerDid, keyLockerReady);
  const dismissed = useSyncExternalStore(
    subscribeBackgroundPromptDismissed,
    () => readBackgroundPromptDismissed(ownerDid),
    () => false,
  );
  const { busy, error, enroll } = useKeyLockerEnrollAction(ownerDid);

  if (suppressed || !ownerDid || !needsEnroll || (!needsReenroll && dismissed)) {
    return null;
  }

  return (
    <div
      className="notice-banner page-banner background-access-banner"
      role="status"
      data-testid={needsReenroll ? 'topbar-key-locker-reset' : 'topbar-key-locker-setup'}
    >
      <span className="background-access-banner-copy">
        <LockKeyhole size={15} aria-hidden="true" />
        <span>
          {needsReenroll
            ? 'Background access was turned off (Key Locker restarted or your permission expired). Reconnect to resume routines and 24/7 connected tools.'
            : 'Finish setup: enable background access so scheduled routines, Memory cleanup, push alerts, and connected AI tools work when your browser is closed.'}
        </span>
      </span>
      <div className="background-access-banner-actions">
        <button
          type="button"
          className="button primary small"
          data-testid="topbar-enable-background-button"
          disabled={busy}
          onClick={() => void enroll()}
        >
          {busy ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />}
          {needsReenroll ? 'Reconnect' : 'Enable background access'}
        </button>
        {!needsReenroll && (
          <button
            type="button"
            className="button ghost small"
            disabled={busy}
            onClick={() => dismissBackgroundPromptForSession(ownerDid)}
          >
            <X size={13} aria-hidden="true" /> Later
          </button>
        )}
      </div>
      {error && (
        <span className="inline-error background-access-banner-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

/**
 * Shared inline status + 1-click enable/reconnect notice for feature panels (Routines, Memory cleanup, Notifications).
 */
export function BackgroundAccessInlineNotice({
  ownerDid,
  keyLockerReady,
  featureLabel,
  pausedTestId,
  resetTestId,
  setupTestId,
  pausedCopy,
  resetCopy,
  setupCopy,
}: {
  ownerDid?: string;
  keyLockerReady?: boolean;
  featureLabel: string;
  pausedTestId: string;
  resetTestId: string;
  setupTestId: string;
  pausedCopy?: string;
  resetCopy?: string;
  setupCopy?: string;
}) {
  const { optOut, needsEnroll, needsReenroll } = useKeyLockerLiveStatus(ownerDid, keyLockerReady);
  const { busy, error, enroll } = useKeyLockerEnrollAction(ownerDid);

  if (optOut) {
    return (
      <p className="inline-warning" role="status" data-testid={pausedTestId}>
        {pausedCopy ?? `Background access is paused in Settings. ${featureLabel} will only run while Briand is open.`}
      </p>
    );
  }
  if (!ownerDid || !needsEnroll) return null;

  return (
    <div
      className="inline-warning background-access-inline"
      role="status"
      data-testid={needsReenroll ? resetTestId : setupTestId}
    >
      <div className="background-access-inline-row">
        <span>
          {needsReenroll
            ? (resetCopy ??
              `Background access was turned off (Key Locker restarted or your permission expired). Reconnect to resume ${featureLabel} while Briand is closed.`)
            : (setupCopy ??
              `Enable background access so ${featureLabel} keep running while your browser is closed.`)}
        </span>
        <button
          type="button"
          className="button secondary small"
          disabled={busy}
          onClick={() => void enroll()}
        >
          {busy ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />}
          {needsReenroll ? 'Reconnect' : 'Enable background access'}
        </button>
      </div>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function KeyLockerSettingsSection({
  ownerDid,
  keyLockerReady,
}: {
  ownerDid?: string;
  keyLockerReady?: boolean;
}) {
  const keyLockerEnabled = Boolean(keyLockerReady) || isKeyLockerEnabled();
  const { optOut, status: klStatus, needsReenroll } = useKeyLockerLiveStatus(ownerDid, keyLockerReady);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const fingerprint = getBuildFingerprint();

  useEffect(() => {
    if (!keyLockerEnabled || !ownerDid) return;
    void confidentialTransport.syncKeyLockerOptOut(ownerDid);
  }, [keyLockerEnabled, ownerDid]);

  async function runAction(work: () => Promise<string>) {
    if (!ownerDid || !keyLockerEnabled) return;
    setSaving(true);
    setNotice('');
    setError('');
    try {
      setNotice(await work());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="settings-section settings-section-grid" data-testid="settings-key-locker">
      <div className="settings-section-label">
        <h2>
          <LockKeyhole size={17} /> Background access
        </h2>
        <p>
          {keyLockerEnabled
            ? 'Keep scheduled routines, Memory cleanup, push alerts, and connected AI tools running while your browser is closed.'
            : 'Security boundaries and attestation disclosures for your private Intel TDX workspace.'}
        </p>
      </div>
      <div className="settings-body">
        {keyLockerEnabled && (
          <>
            <div
              className="settings-key-locker-status"
              data-testid="key-locker-enrollment-status"
              style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}
            >
              <span className="pill">
                {optOut
                  ? 'Paused (zero-storage opt-out)'
                  : klStatus?.enrolled
                    ? `Active${klStatus.expiresAt ? ` · expires ${new Date(klStatus.expiresAt).toLocaleDateString()}` : ''}`
                    : 'Not enabled yet'}
              </span>
              {ownerDid && !optOut && (
                <button
                  type="button"
                  className={klStatus?.enrolled ? 'button secondary small' : 'button primary small'}
                  data-testid="key-locker-enroll-button"
                  disabled={saving}
                  onClick={() =>
                    void runAction(async () => {
                      await enrollKeyLocker(ownerDid);
                      return 'Verified Key Locker hardware and sealed your dedicated background permission. Scheduled routines, Memory cleanup, connected AI tools, and push alerts will now run while your browser is closed.';
                    })
                  }
                >
                  {saving ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />}
                  {klStatus?.enrolled ? 'Refresh background permission' : 'Enable background access'}
                </button>
              )}
              {ownerDid && klStatus?.enrolled && (
                <button
                  type="button"
                  className="button ghost small"
                  data-testid="key-locker-purge-button"
                  disabled={saving}
                  onClick={() =>
                    void runAction(async () => {
                      await purgeKeyLockerBundle(ownerDid);
                      return 'Purged and cryptographically shredded your stored Key Locker permission.';
                    })
                  }
                >
                  <Trash2 size={13} /> Purge stored key
                </button>
              )}
            </div>
            {needsReenroll && (
              <p className="inline-warning" role="status" data-testid="key-locker-reset-warning">
                Background access was turned off (Key Locker restarted or your permission expired). Click{' '}
                <strong>Enable background access</strong> above to turn it back on.
              </p>
            )}
            <label className="settings-toggle-row" data-testid="key-locker-opt-out-toggle">
              <input
                type="checkbox"
                checked={optOut}
                disabled={saving || !ownerDid}
                onChange={event => {
                  if (!ownerDid) return;
                  const checked = event.target.checked;
                  void runAction(async () => {
                    await setKeyLockerOptOutSealed(ownerDid, checked);
                    return checked
                      ? 'Background access paused. Scheduled routines and offline connected tools only run while Briand is open.'
                      : 'Pause cleared. Click Enable background access above to turn background routines and 24/7 connected tools back on.';
                  });
                }}
              />
              <span>
                Pause background access while browser is closed (never store my permission in the Key Locker)
              </span>
            </label>
            {notice && (
              <p className="inline-notice" role="status">
                {notice}
              </p>
            )}
            {error && (
              <p className="inline-error" role="alert">
                {error}
              </p>
            )}
          </>
        )}
        <details className="settings-details" open={!keyLockerEnabled}>
          <summary>
            <ShieldCheck size={15} /> Security boundaries &amp; disclosures
          </summary>
          <ul className="confidential-disclosure-list">
            <li>
              <strong>Private vault:</strong> Confidential data uses dedicated <code>briand-private/v1</code> and{' '}
              <code>workspace-secrets/v1</code> Enbox protocols isolated from other apps.
            </li>
            <li>
              <strong>Hardware verification:</strong> Your browser verifies each GCP Intel TDX workspace offline in WASM
              before sending your delegate or <code>K_user</code>.
            </li>
            <li>
              <strong>Live web search:</strong> Web searches call Brave Search directly from the attested Intel TDX
              enclave with zero query text touching Cloudflare.
            </li>
            <li>
              <strong>Inference router boundary:</strong> Tinfoil runs model requests over EHBP through its attested
              Inference Router, which can decrypt requests inside its enclave boundary to forward to verified model
              servers.
            </li>
            {keyLockerEnabled ? (
              <li>
                <strong>RAM-only Key Locker:</strong> Background access uses a dedicated narrow delegate (read-only
                access to your collections and limited writes to Briand’s private vault) sealed directly to a RAM-only
                Intel TDX Key Locker enclave (verified with 2-of-3 cosigning and Sigstore Rekor transparency
                verification). Nothing is written to disk or cloud storage.
              </li>
            ) : (
              <li>
                <strong>Unattended wakes disabled:</strong> Background routines, Memory Dream, and connected AI tools
                only run while Private Briand is open.
              </li>
            )}
            <li>
              <strong>Web origin trust:</strong> While using Briand in a regular web browser, the{' '}
              <code>private.briand.app</code> origin (and its Cloudflare operator) remains trusted until a signed native
              app ships.
            </li>
            {fingerprint && (
              <li>
                <strong>Build fingerprint:</strong> <code>{fingerprint}</code>
              </li>
            )}
          </ul>
        </details>
      </div>
    </div>
  );
}
