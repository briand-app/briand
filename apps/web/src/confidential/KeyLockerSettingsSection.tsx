import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { LoaderCircle, LockKeyhole, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { browserBackground } from '../background-client';
import { browserData } from '../enbox';
import { getBuildFingerprint, isKeyLockerEnabled } from './config';
import {
  enrollKeyLocker,
  ensureKeyLockerAutoEnrolled,
  getCachedKeyLockerStatus,
  getKeyLockerAutoEnrollError,
  isKeyLockerAutoEnrolling,
  purgeKeyLockerBundle,
  refreshKeyLockerStatus,
  setKeyLockerOptOutSealed,
  subscribeKeyLockerStatus,
  type KeyLockerOwnerStatus,
} from './key-locker-client';
import { confidentialTransport, readStoredKeyLockerOptOut, subscribeKeyLockerOptOut } from './transport';
import { errorText } from '../shared/ui';
import './confidential.css';

const FOCUS_RECHECK_MIN_INTERVAL_MS = 30_000;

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
 * Reads live session-scoped Key Locker status, silently auto-enrolls when background access
 * is active (not paused), and re-checks on tab focus (throttled to 30s) so long-open tabs
 * automatically heal after a RAM-only Key Locker restart with zero prompts.
 */
export function useKeyLockerLiveStatus(
  ownerDid?: string,
  keyLockerReady?: boolean,
): {
  optOut: boolean;
  syncing: boolean;
  syncError: string;
  sessionReady: boolean;
  status: KeyLockerOwnerStatus | null;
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
  const syncing = useSyncExternalStore(
    subscribeKeyLockerStatus,
    () => isKeyLockerAutoEnrolling(ownerDid),
    () => false,
  );
  const syncError = useSyncExternalStore(
    subscribeKeyLockerStatus,
    () => getKeyLockerAutoEnrollError(ownerDid),
    () => '',
  );

  useEffect(() => {
    if (!keyLockerEnabled || !ownerDid || !sessionReady) return;
    if (optOut) {
      if (!getCachedKeyLockerStatus(ownerDid)) {
        void refreshKeyLockerStatus(ownerDid);
      }
    } else {
      void ensureKeyLockerAutoEnrolled(ownerDid);
    }
    const recheckOnFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refreshKeyLockerStatus(ownerDid, { minIntervalMs: FOCUS_RECHECK_MIN_INTERVAL_MS }).then(refreshed => {
        if (!optOut && refreshed?.available && !refreshed.zeroStorageOptOut && !refreshed.enrolled) {
          void ensureKeyLockerAutoEnrolled(ownerDid, { currentStatus: refreshed });
        }
      });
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
  }, [keyLockerEnabled, ownerDid, sessionReady, sessionId, optOut]);

  return {
    optOut,
    syncing,
    syncError,
    sessionReady,
    status,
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
      await enrollKeyLocker(ownerDid, { clearOptOut: true });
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
 * Shared inline status notice for feature panels (Routines, Memory cleanup, Notifications).
 * Quietly stays hidden when background access is active or auto-syncing; surfaces a notice
 * only when the user explicitly paused background access in Settings or auto-sync hit an error.
 */
export function BackgroundAccessInlineNotice({
  ownerDid,
  keyLockerReady,
  featureLabel,
  pausedTestId,
  pausedCopy,
}: {
  ownerDid?: string;
  keyLockerReady?: boolean;
  featureLabel: string;
  pausedTestId: string;
  pausedCopy?: string;
}) {
  const { optOut, syncError } = useKeyLockerLiveStatus(ownerDid, keyLockerReady);
  const { busy, error, enroll } = useKeyLockerEnrollAction(ownerDid);

  if (optOut) {
    return (
      <p className="inline-warning" role="status" data-testid={pausedTestId}>
        {pausedCopy ?? `Background access is paused in Settings. ${featureLabel} will only run while Briand is open.`}
      </p>
    );
  }
  if (!ownerDid || !syncError) return null;

  return (
    <div className="inline-warning background-access-inline" role="status">
      <div className="background-access-inline-row">
        <span>Couldn’t sync background access automatically ({syncError}).</span>
        <button type="button" className="button secondary small" disabled={busy} onClick={() => void enroll()}>
          {busy ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />}
          Retry sync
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
  const { optOut, syncing, syncError, status: klStatus } = useKeyLockerLiveStatus(ownerDid, keyLockerReady);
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
            ? 'Automatically keeps scheduled routines, Memory cleanup, push alerts, and connected AI tools running while your browser is closed.'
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
                    : syncing
                      ? 'Syncing…'
                      : 'Not synced'}
              </span>
              {ownerDid && !optOut && (
                <button
                  type="button"
                  className={klStatus?.enrolled ? 'button secondary small' : 'button primary small'}
                  data-testid="key-locker-enroll-button"
                  disabled={saving || syncing}
                  onClick={() =>
                    void runAction(async () => {
                      await enrollKeyLocker(ownerDid, { clearOptOut: true });
                      return 'Verified Key Locker hardware and synced background access.';
                    })
                  }
                >
                  {saving || syncing ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />}
                  {klStatus?.enrolled ? 'Sync now' : 'Retry sync'}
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
                      await setKeyLockerOptOutSealed(ownerDid, true);
                      return 'Purged and cryptographically shredded your stored Key Locker permission, and paused background access.';
                    })
                  }
                >
                  <Trash2 size={13} /> Purge &amp; pause
                </button>
              )}
            </div>
            {!optOut && syncError && !error && (
              <p className="inline-warning" role="status" data-testid="key-locker-sync-warning">
                Background access could not sync automatically ({syncError}). Click <strong>Retry sync</strong> above.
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
                    if (checked) {
                      await setKeyLockerOptOutSealed(ownerDid, true);
                      return 'Background access paused. Scheduled routines and offline connected tools only run while Briand is open.';
                    }
                    await enrollKeyLocker(ownerDid, { clearOptOut: true });
                    return 'Background access resumed and synced to Key Locker.';
                  });
                }}
              />
              <span>Pause background access while browser is closed (never store my permission in the Key Locker)</span>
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
                <strong>RAM-only Key Locker:</strong> Background access automatically seals a filtered copy of your
                wallet session (with <code>workspace-secrets/v1</code>, delete, and collection-write grants stripped)
                directly to a RAM-only Intel TDX Key Locker enclave (verified with 2-of-3 cosigning and Sigstore Rekor
                transparency verification). Unattended wakes are confined in-enclave to read-only access on your
                collections and limited writes to Briand’s private vault. Nothing is written to disk or cloud storage.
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
