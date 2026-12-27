import { useEffect, useState, useSyncExternalStore } from 'react';
import { LockKeyhole, ShieldCheck } from 'lucide-react';
import { getBuildFingerprint, isConfidentialMode, isKeyLockerEnabled } from './config';
import { confidentialTransport, readStoredKeyLockerOptOut, subscribeKeyLockerOptOut } from './transport';
import { errorText } from '../shared/ui';
import './confidential.css';

export function useKeyLockerOptOut(ownerDid?: string): boolean {
  return useSyncExternalStore(
    subscribeKeyLockerOptOut,
    () => (isConfidentialMode() && isKeyLockerEnabled() ? readStoredKeyLockerOptOut(ownerDid) : false),
    () => false,
  );
}

export function KeyLockerSettingsSection({ ownerDid }: { ownerDid?: string }) {
  const keyLockerEnabled = isKeyLockerEnabled();
  const optOut = useKeyLockerOptOut(ownerDid);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const fingerprint = getBuildFingerprint();

  useEffect(() => {
    if (!isConfidentialMode() || !keyLockerEnabled || !ownerDid) return;
    void confidentialTransport.syncKeyLockerOptOut(ownerDid);
  }, [keyLockerEnabled, ownerDid]);

  if (!isConfidentialMode()) return null;

  async function toggle(checked: boolean) {
    if (!ownerDid || !keyLockerEnabled) return;
    setSaving(true);
    setNotice('');
    setError('');
    try {
      await confidentialTransport.setKeyLockerOptOut(ownerDid, checked);
      setNotice(
        checked
          ? 'Key Locker storage disabled. Overnight routines and offline MCP pause while all tabs are closed.'
          : 'Key Locker enabled for authorized 24/7 routines, Memory Dream, and offline MCP wakes.',
      );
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
          <LockKeyhole size={17} /> Confidential Execution (Experimental)
        </h2>
        <p>
          {keyLockerEnabled
            ? 'Control how your private Intel TDX workspace wakes while your browser is closed.'
            : 'Security boundaries and attestation disclosures for your private Intel TDX workspace.'}
        </p>
      </div>
      <div className="settings-body">
        {keyLockerEnabled && (
          <>
            <label className="settings-toggle-row" data-testid="key-locker-opt-out-toggle">
              <input
                type="checkbox"
                checked={optOut}
                disabled={saving || !ownerDid}
                onChange={event => void toggle(event.target.checked)}
              />
              <span>
                Never store my permission in the Key Locker — pause overnight routines and offline MCP when closed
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
              <strong>Vault separation:</strong> Confidential data uses <code>briand-private/v1</code> and{' '}
              <code>workspace-secrets/v1</code>, unreadable by standard <code>briand.app</code>.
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
            {!keyLockerEnabled && (
              <li>
                <strong>Unattended wakes disabled:</strong> Key Locker background wakes for overnight routines and
                offline MCP are disabled in this experimental release.
              </li>
            )}
            <li>
              <strong>Visible metadata:</strong> Cloudflare and GCP operators can still observe account IDs, timing,
              ciphertext sizes, usage, and billing metadata.
            </li>
            <li>
              <strong>Web origin trust:</strong> <code>private.briand.app</code> uses a dedicated deploy token on the
              same Cloudflare account as standard <code>briand.app</code> with hardware MFA and published build
              fingerprints{fingerprint ? ` (${fingerprint})` : ''}. A future signed native app removes web-origin trust.
            </li>
          </ul>
        </details>
      </div>
    </div>
  );
}
