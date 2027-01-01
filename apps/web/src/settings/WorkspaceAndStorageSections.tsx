import { useState } from 'react';
import { ExternalLink, HardDrive, LoaderCircle, PauseCircle, RefreshCw, Server } from 'lucide-react';
import type { AccountOverviewResponse } from '../api';
import { browserBackground } from '../background-client';
import { retrySignInNow } from '../inference-auth';
import { errorText } from '../shared/ui';
import {
  EMPTY_STORAGE_ESTIMATE,
  formatStorageEstimateLabel,
  storagePercentUsed,
  type ClientStorageEstimate,
} from '../shell/usage-copy';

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

  const activeHours = workspace ? workspace.activeComputeSeconds / 3600 : 0;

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
                  Confidential VM · {workspace.region}
                </span>
              )}
            </div>
            {workspace.provisioned ? (
              <details className="settings-details">
                <summary>Technical details</summary>
                <dl className="overview-kv">
                  <div>
                    <dt>Runtime</dt>
                    <dd>Confidential Intel TDX VM</dd>
                  </div>
                  <div>
                    <dt>Active time</dt>
                    <dd>{activeHours.toFixed(2)} hrs</dd>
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
  walletStorageHref,
  storageEstimate = EMPTY_STORAGE_ESTIMATE,
  loadingOverview,
  onReloadOverview,
}: {
  walletStorageHref: string;
  storageEstimate?: ClientStorageEstimate;
  loadingOverview: boolean;
  onReloadOverview(): void;
}) {
  const usedPct = storagePercentUsed(storageEstimate.usedBytes, storageEstimate.limitBytes);
  const progressClass = usedPct >= 95 ? ' is-full' : usedPct >= 75 ? ' is-warn' : '';

  return (
    <div className="settings-section settings-section-grid" data-testid="node-storage-section">
      <div className="settings-section-label">
        <h2>
          <HardDrive size={17} /> Cloud Storage
        </h2>
        <p>Estimated space used by your encrypted chats, memories, files, and apps on your Enbox Nodes.</p>
      </div>
      <div className="settings-body">
        <div className="overview-metric-card" style={{ marginBottom: 12 }}>
          <div className="overview-metric-head">
            <span className="overview-metric-label">Enbox Node estimate</span>
            <strong className="overview-metric-pct">{formatStorageEstimateLabel(storageEstimate)}</strong>
          </div>
          {!storageEstimate.unavailable && (
            <div
              className={`overview-progress${progressClass}`}
              role="progressbar"
              aria-label="Cloud Storage estimate"
              aria-valuenow={usedPct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <span style={{ width: `${usedPct}%` }} />
            </div>
          )}
          <small className="overview-metric-sub">
            {storageEstimate.unavailable
              ? 'Could not estimate local vault storage right now. Refresh or manage storage in Enbox Wallet.'
              : 'Estimated locally from your synced browser vault. Private mode never inspects your Enbox Node from Cloudflare.'}
          </small>
        </div>

        <div className="settings-buttons">
          <a className="button secondary" href={walletStorageHref} target="_blank" rel="noopener noreferrer">
            Manage in Enbox Wallet <ExternalLink size={14} />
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
