import { useState } from 'react';
import { ExternalLink, HardDrive, LoaderCircle, PauseCircle, RefreshCw, Server } from 'lucide-react';
import type { AccountOverviewResponse } from '../api';
import { browserBackground } from '../background-client';
import { retrySignInNow } from '../inference-auth';
import { errorText } from '../shared/ui';

export function WorkspaceSection({
  workspace,
  onStopped,
}: {
  workspace?: AccountOverviewResponse['workspace'];
  onStopped(): void;
}) {
  const [stopping, setStopping] = useState(false);
  const [stopMessage, setStopMessage] = useState('');
  const [stopError, setStopError] = useState('');

  const workspacePill = !workspace
    ? null
    : workspace.status === 'running'
      ? { tone: 'success', label: 'Awake' }
      : workspace.status === 'suspended'
        ? { tone: 'muted', label: 'Sleeping' }
        : { tone: 'muted', label: 'Ready on demand' };

  const resourceParts = workspace
    ? [
        workspace.vcpus !== null ? `${workspace.vcpus} vCPU` : null,
        workspace.memoryMb !== null ? `${workspace.memoryMb} MB memory` : null,
        workspace.volumeGb !== null ? `${workspace.volumeGb} GB` : null,
      ].filter(Boolean)
    : [];

  async function stopBackground() {
    setStopping(true);
    setStopMessage('');
    setStopError('');
    try {
      await browserBackground.disable();
      setStopMessage('Background work is stopped. It starts again the next time you send a request or reload.');
      onStopped();
    } catch (error) {
      setStopError(errorText(error));
    } finally {
      setStopping(false);
    }
  }

  return (
    <div className="settings-section settings-section-grid">
      <div className="settings-section-label">
        <h2>
          <Server size={17} /> Briand Workspace
        </h2>
        <p>Briand runs your private Intel TDX workspace on demand and can finish tasks while this tab is closed.</p>
      </div>
      <div className="settings-body">
        {workspace && workspacePill && (
          <div className="overview-workspace-box">
            <div className="overview-head-row">
              <span className={`pill ${workspacePill.tone}`}>{workspacePill.label}</span>
              {workspace.provisioned && workspace.region && (
                <span className="field-hint" style={{ margin: 0 }}>
                  {workspace.provider === 'local' ? 'Local workspace' : 'Confidential VM'} · {workspace.region}
                </span>
              )}
            </div>
            {workspace.provisioned ? (
              <details className="settings-details">
                <summary>Technical details</summary>
                <dl className="overview-kv">
                  <div>
                    <dt>{resourceParts.length > 0 ? 'Resources' : 'Runtime'}</dt>
                    <dd>{resourceParts.length > 0 ? resourceParts.join(' · ') : 'Confidential Intel TDX VM'}</dd>
                  </div>
                  <div>
                    <dt>Active time</dt>
                    <dd>{workspace.activeHours.toFixed(2)} hrs</dd>
                  </div>
                </dl>
              </details>
            ) : (
              <p className="field-hint">Starts automatically the first time you chat or run a background task.</p>
            )}
          </div>
        )}
        <p>Stopping cancels active jobs and shuts down your private workspace until your next request.</p>
        <button className="button secondary" disabled={stopping} onClick={() => void stopBackground()}>
          {stopping ? <LoaderCircle size={14} className="spin" /> : <PauseCircle size={14} />} Stop background work
        </button>
        {stopMessage && (
          <p className="inline-notice" role="status">
            {stopMessage}
          </p>
        )}
        {stopError && (
          <p className="inline-error" role="alert">
            {stopError}
          </p>
        )}
      </div>
    </div>
  );
}

export function NodeStorageSection({
  storage,
  walletCreditsHref,
  loadingOverview,
  onReloadOverview,
}: {
  storage: NonNullable<AccountOverviewResponse['storage']>;
  walletCreditsHref: string;
  loadingOverview: boolean;
  onReloadOverview(): void;
}) {
  return (
    <div className="settings-section settings-section-grid">
      <div className="settings-section-label">
        <h2>
          <HardDrive size={17} /> Enbox Node Storage
        </h2>
        <p>See how much space your chats, memories, and apps use. Manage storage in Enbox Wallet.</p>
      </div>
      <div className="settings-body">
        {storage.resolutionError && <p className="field-hint">{storage.resolutionError}</p>}

        <p className="settings-note">
          Private mode does not inspect your Enbox Node from Cloudflare. Manage storage directly in Enbox Wallet.
        </p>

        <div className="settings-buttons">
          <a className="button secondary" href={walletCreditsHref} target="_blank" rel="noopener noreferrer">
            Manage storage in Enbox Wallet <ExternalLink size={14} />
          </a>
          <button
            type="button"
            className="button secondary small"
            disabled={loadingOverview}
            onClick={() => {
              retrySignInNow();
              onReloadOverview();
            }}
          >
            {loadingOverview ? <LoaderCircle size={13} className="spin" /> : <RefreshCw size={13} />} Refresh
          </button>
        </div>
      </div>
    </div>
  );
}
