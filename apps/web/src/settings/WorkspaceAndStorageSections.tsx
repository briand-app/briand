import { useState } from 'react';
import { ExternalLink, HardDrive, LoaderCircle, PauseCircle, RefreshCw, Server } from 'lucide-react';
import type { AccountDwnNodeStatus, AccountOverviewResponse } from '../api';
import { browserBackground } from '../background-client';
import { isConfidentialMode } from '../confidential/config';
import { formatBytes, formatHost } from '../format';
import { retrySignInNow } from '../inference-auth';
import { errorText } from '../shared/ui';

function dwnProviderLabel(provider: AccountDwnNodeStatus['provider']): string {
  if (provider === 'enbox-cf-east') return 'Enbox Cloud · US East';
  if (provider === 'enbox-cf-west') return 'Enbox Cloud · US West';
  return 'External Enbox Node';
}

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
        <p>Briand can finish tasks and refresh your apps while this tab is closed.</p>
      </div>
      <div className="settings-body">
        {workspace && workspacePill && (
          <div className="overview-workspace-box">
            <div className="overview-head-row">
              <span className={`pill ${workspacePill.tone}`}>{workspacePill.label}</span>
              {workspace.provisioned && workspace.region && (
                <span className="field-hint" style={{ margin: 0 }}>
                  {workspace.provider === 'cloudflare' ? 'Briand Cloud' : 'Workspace'} · {workspace.region}
                </span>
              )}
            </div>
            {workspace.provisioned ? (
              <details className="settings-details">
                <summary>Technical details</summary>
                <dl className="overview-kv">
                  <div>
                    <dt>Resources</dt>
                    <dd>
                      {workspace.vcpus ?? 1} vCPU · {workspace.memoryMb ?? 512} MB memory · {workspace.volumeGb ?? 1} GB
                    </dd>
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
        <p>Stopping cancels active jobs and turns off scheduled app refreshes.</p>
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

        {storage.dwnNodes.length === 0 ? (
          <p className="settings-note">
            {isConfidentialMode()
              ? 'Private mode does not inspect your Enbox Node from Cloudflare. Manage storage directly in Enbox Wallet.'
              : 'No storage is linked to this account yet.'}
          </p>
        ) : (
          <div className="dwn-node-list">
            {storage.dwnNodes.map(node => {
              const limitBytes = node.storage?.limitBytes ?? 0;
              const usedBytes = node.storage?.usedBytes ?? 0;
              const pct = limitBytes > 0 ? Math.min(100, Math.round((usedBytes / limitBytes) * 100)) : 0;
              const isFull = limitBytes > 0 && pct >= 98;
              const isHigh = limitBytes > 0 && pct >= 85 && !isFull;
              return (
                <div className="dwn-node-card" key={node.endpoint}>
                  <div className="dwn-node-head">
                    <div>
                      <strong className="dwn-node-host">{formatHost(node.endpoint, { includePort: true })}</strong>
                      <span className="dwn-node-provider">{dwnProviderLabel(node.provider)}</span>
                    </div>
                    <span
                      className={`pill ${!node.reachable ? 'warn' : node.suspended ? 'warn' : node.registered === false ? 'muted' : isFull ? 'danger' : isHigh ? 'warn' : 'success'}`}
                    >
                      {!node.reachable
                        ? 'Unreachable'
                        : node.suspended
                          ? 'Paused'
                          : node.registered === false
                            ? 'Not registered'
                            : isFull
                              ? 'Storage full'
                              : isHigh
                                ? 'Almost full'
                                : 'Online'}
                    </span>
                  </div>

                  {node.storage && node.registered !== false && (
                    <div className="dwn-node-metrics">
                      <div className="dwn-node-usage-row">
                        <span>
                          <strong>{formatBytes(usedBytes)}</strong>
                          {limitBytes > 0 ? ` used of ${formatBytes(limitBytes)}` : ' used'}
                        </span>
                        {node.storage.messageCount !== null && (
                          <span className="dwn-node-msgs">{node.storage.messageCount.toLocaleString()} records</span>
                        )}
                      </div>
                      {limitBytes > 0 && (
                        <div
                          className={`overview-progress${isFull ? ' is-full' : isHigh ? ' is-warn' : ''}`}
                          aria-hidden="true"
                        >
                          <span style={{ width: `${pct}%` }} />
                        </div>
                      )}
                    </div>
                  )}

                  {(isFull || isHigh) && (
                    <p className="inline-error" style={{ marginTop: 4 }}>
                      {isFull ? 'Your Enbox Node is full and new saves will fail.' : 'Your Enbox Node is nearly full.'}{' '}
                      <a
                        href={walletCreditsHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ textDecoration: 'underline', fontWeight: 600 }}
                      >
                        Add storage in Enbox Wallet
                      </a>
                    </p>
                  )}

                  {node.leases.length > 0 && (
                    <p className="field-hint">
                      Active storage plans:{' '}
                      {node.leases
                        .map(l => `${formatBytes(l.bytes)} until ${new Date(l.expiresAt).toLocaleDateString()}`)
                        .join(' · ')}
                    </p>
                  )}

                  {node.note && <p className="field-hint">{node.note}</p>}
                </div>
              );
            })}
          </div>
        )}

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
