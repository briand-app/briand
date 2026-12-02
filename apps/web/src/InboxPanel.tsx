import {
  AlertTriangle,
  Check,
  CheckCheck,
  Cpu,
  ExternalLink,
  FileCode2,
  Inbox,
  LoaderCircle,
  Plug,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { moduleTitle } from '@briand/shared/module-directory';
import { recordFacts, recordTitle, typeLabel } from '@briand/shared/record-display';
import { STARTER_MODULE_PACKS } from '@briand/shared/starter-protocols';
import { formatWorkerReportText } from '@briand/shared/worker-triggers';
import { findDirectoryBundle } from './browser-protocols';
import {
  confirmPreparedConnectorDraft,
  confirmStagedConnectorMemory,
  gatewayApi,
  resolveProtocolId,
} from './approval-service';
import {
  fetchRemoteInboxSnapshot,
  type PreparedConnectorModuleDraft,
  type ServerStagedConnectorProposal,
} from './inbox-service';
import {
  browserWorkers,
  type PendingFleetProposalItem,
} from './workers-client';
import { watchChanges } from './change-stream';
import { errorText } from './ui';
import './inbox.css';

export type InboxFilterTab = 'all' | 'workers' | 'connectors' | 'drafts';

export interface InboxPanelProps {
  active: boolean;
  connected: boolean;
  ownerDid?: string;
  onConnect: () => void;
  onMemorySaved?: () => void;
  onOpenModule?: (protocolIdOrUri?: string) => void;
  onPendingCountChange?: (
    count: number,
    remoteCounts?: { remoteTotal: number; connectorMemoryIds: string[] },
  ) => void;
}

function formatProtocolLabel(protocolUri: string): string {
  const bundle = findDirectoryBundle(protocolUri);
  if (bundle) return moduleTitle(bundle);
  const starter = STARTER_MODULE_PACKS.find(pack => pack.moduleUri === protocolUri);
  if (starter) return starter.label;
  try {
    const parsed = new URL(protocolUri);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const name = segments.at(-2) || segments.at(-1) || parsed.hostname;
    return name.replace(/-/g, ' ');
  } catch {
    return protocolUri;
  }
}

function verifiedDomainLabel(verifiedOrigin?: string): string | null {
  if (!verifiedOrigin) return null;
  try {
    return new URL(verifiedOrigin).hostname;
  } catch {
    return verifiedOrigin;
  }
}

export function InboxPanel({
  active,
  connected,
  ownerDid,
  onConnect,
  onMemorySaved,
  onOpenModule,
  onPendingCountChange,
}: InboxPanelProps) {
  const [workerProposals, setWorkerProposals] = useState<PendingFleetProposalItem[]>([]);
  const [connectorProposals, setConnectorProposals] = useState<ServerStagedConnectorProposal[]>([]);
  const [preparedDrafts, setPreparedDrafts] = useState<PreparedConnectorModuleDraft[]>([]);
  const [filter, setFilter] = useState<InboxFilterTab>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('approveDraft')) return 'drafts';
    }
    return 'all';
  });
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [hasLoadedSnapshot, setHasLoadedSnapshot] = useState(false);
  const onPendingCountChangeRef = useRef(onPendingCountChange);
  onPendingCountChangeRef.current = onPendingCountChange;

  const refreshQueue = useCallback(async () => {
    if (!connected || !ownerDid) {
      setWorkerProposals([]);
      setConnectorProposals([]);
      setPreparedDrafts([]);
      setHasLoadedSnapshot(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const snapshot = await fetchRemoteInboxSnapshot();
      setWorkerProposals(snapshot.workerProposals);
      setConnectorProposals(snapshot.connectorProposals);
      setPreparedDrafts(snapshot.preparedDrafts);
      setHasLoadedSnapshot(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [connected, ownerDid]);

  useEffect(() => {
    if (!active || !connected || !ownerDid) return;
    void refreshQueue();
    return watchChanges(ownerDid, 'connectors', () => void refreshQueue());
  }, [active, connected, ownerDid, refreshQueue]);

  const totalPending =
    workerProposals.length +
    connectorProposals.length +
    preparedDrafts.length;
  const filterTabs = ([
    ['all', `All (${totalPending})`, totalPending],
    ['workers', `Briefings (${workerProposals.length})`, workerProposals.length],
    ['connectors', `Connected Tools (${connectorProposals.length})`, connectorProposals.length],
    ['drafts', `Module Drafts (${preparedDrafts.length})`, preparedDrafts.length],
  ] as const).filter(([tabId, , count]) => tabId === 'all' || count > 0);

  useEffect(() => {
    onPendingCountChangeRef.current?.(
      totalPending,
      hasLoadedSnapshot
        ? {
            remoteTotal:
              workerProposals.length + connectorProposals.length + preparedDrafts.length,
            connectorMemoryIds: connectorProposals.map(item => item.memory.id),
          }
        : undefined,
    );
  }, [
    totalPending,
    hasLoadedSnapshot,
    workerProposals.length,
    connectorProposals,
    preparedDrafts.length,
  ]);

  async function approveWorkerItem(item: PendingFleetProposalItem) {
    // Ensure any starter module target protocol is installed before committing if custom protocol
    if (
      item.targetProtocol &&
      item.targetProtocol !== 'https://enbox.id/protocols/workspace-data/v1' &&
      STARTER_MODULE_PACKS.some(p => p.moduleUri === item.targetProtocol)
    ) {
      await resolveProtocolId(item.targetProtocol);
    }
    await browserWorkers.approveProposal(item.slotIndex, item);
    setWorkerProposals(prev => prev.filter(p => p.proposalId !== item.proposalId));
    onMemorySaved?.();
  }

  async function approveConnectorItem(item: ServerStagedConnectorProposal) {
    if (!ownerDid) {
      throw new Error('Connect your Enbox Wallet before approving connector suggestions.');
    }
    await confirmStagedConnectorMemory({
      ownerDid,
      proposalId: item.proposalId,
      memory: item.memory,
    });
    setConnectorProposals(prev => prev.filter(p => p.proposalId !== item.proposalId));
    onMemorySaved?.();
  }

  async function approvePreparedDraftItem(draft: PreparedConnectorModuleDraft) {
    await confirmPreparedConnectorDraft(draft);
    setPreparedDrafts(prev => prev.filter(d => d.draftId !== draft.draftId));
    onMemorySaved?.();
  }

  async function handleApproveWorker(item: PendingFleetProposalItem) {
    setBusyKey(`worker:${item.proposalId}`);
    setError('');
    setNotice('');
    try {
      await approveWorkerItem(item);
      setNotice(`Saved "${item.title}" to your vault.`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDismissWorker(item: PendingFleetProposalItem) {
    setBusyKey(`worker:${item.proposalId}`);
    setError('');
    setNotice('');
    try {
      await browserWorkers.rejectProposal(item.slotIndex, item.proposalId);
      setWorkerProposals(prev => prev.filter(p => p.proposalId !== item.proposalId));
      setNotice(`Dismissed "${item.title}".`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleApproveConnector(item: ServerStagedConnectorProposal) {
    setBusyKey(`conn:${item.proposalId}`);
    setError('');
    setNotice('');
    try {
      await approveConnectorItem(item);
      setNotice('Saved connector suggestion to your memories.');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDismissConnector(item: ServerStagedConnectorProposal) {
    setBusyKey(`conn:${item.proposalId}`);
    setError('');
    setNotice('');
    try {
      await gatewayApi(`/connectors/proposals/${encodeURIComponent(item.proposalId)}/verdict`, {
        method: 'POST',
        body: JSON.stringify({ verdict: 'dismissed' }),
      });
      setConnectorProposals(prev => prev.filter(p => p.proposalId !== item.proposalId));
      setNotice('Dismissed connector suggestion.');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleApproveDraft(draft: PreparedConnectorModuleDraft) {
    setBusyKey(`draft:${draft.draftId}`);
    setError('');
    setNotice('');
    try {
      await approvePreparedDraftItem(draft);
      setNotice(`Saved draft into ${formatProtocolLabel(draft.protocol)}.`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDismissDraft(draft: PreparedConnectorModuleDraft) {
    setBusyKey(`draft:${draft.draftId}`);
    setError('');
    setNotice('');
    try {
      await gatewayApi(`/connectors/drafts/${encodeURIComponent(draft.draftId)}/verdict`, {
        method: 'POST',
        body: JSON.stringify({ verdict: 'dismissed' }),
      });
      setPreparedDrafts(prev => prev.filter(d => d.draftId !== draft.draftId));
      setNotice('Dismissed module draft.');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyKey(null);
    }
  }

  // Batch approval is limited to worker proposals that carry an Ed25519 signature and no
  // `untrusted-external` taint. Each one is still cryptographically verified against the
  // escrowed worker key in approveProposal. Connector suggestions, MCP prepared drafts, and
  // unreviewed memories have no signature to verify here, so they always need individual review.
  const batchEligibleWorkerProposals = useMemo(
    () =>
      workerProposals.filter(
        item =>
          Boolean(item.workerSignature) &&
          !(item.taintLabels ?? []).includes('untrusted-external'),
      ),
    [workerProposals],
  );
  const verifiedCount = batchEligibleWorkerProposals.length;

  async function handleApproveAllVerified() {
    setBatchBusy(true);
    setError('');
    setNotice('');
    let approved = 0;
    let failed = 0;
    let firstError = '';
    for (const item of batchEligibleWorkerProposals) {
      try {
        await approveWorkerItem(item);
        approved += 1;
      } catch (err) {
        failed += 1;
        if (!firstError) {
          firstError = errorText(err);
        }
      }
    }
    const approvedText =
      approved > 0
        ? `Approved ${approved} signed worker proposal${approved === 1 ? '' : 's'}.`
        : 'No signed worker proposals were approved.';
    const failedText =
      failed > 0
        ? ` ${failed} could not be verified and ${failed === 1 ? 'was' : 'were'} left for review.`
        : '';
    setNotice(`${approvedText}${failedText}`);
    if (firstError) setError(firstError);
    setBatchBusy(false);
  }

  if (!active) return null;

  const showWorkers = filter === 'all' || filter === 'workers';
  const showConnectors = filter === 'all' || filter === 'connectors';
  const showDrafts = filter === 'all' || filter === 'drafts';

  const visibleCount =
    (showWorkers ? workerProposals.length : 0) +
    (showConnectors ? connectorProposals.length : 0) +
    (showDrafts ? preparedDrafts.length : 0);

  return (
    <section className="inbox-workspace" role="region" aria-label="Review Inbox">
      {connected && <div className="inbox-header-actions">
          {connected && verifiedCount > 0 && (
            <button
              type="button"
              className="button primary"
              data-testid="inbox-approve-all-verified"
              disabled={batchBusy || Boolean(busyKey)}
              onClick={() => void handleApproveAllVerified()}
            >
              {batchBusy ? (
                <LoaderCircle size={13} className="spin" />
              ) : (
                <CheckCheck size={13} />
              )}
              Save all briefings ({verifiedCount})
            </button>
          )}
      </div>}

      {error && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <div>
            <button type="button" onClick={() => setError('')}>
              Dismiss
            </button>
          </div>
        </div>
      )}

      {notice && (
        <div className="notice-banner" role="status">
          {notice}
        </div>
      )}

      {!connected ? (
        <div className="inbox-empty">
          <Inbox size={28} />
          <h3>Connect your Enbox Wallet to review staged items</h3>
          <p>
            Items are verified and saved directly to your Enbox Node.
          </p>
          <button type="button" className="button primary" onClick={onConnect}>
            Connect Enbox Wallet
          </button>
        </div>
      ) : (
        <>
          {/* Filters appear only when items span more than one kind; empty kinds are hidden. */}
          {filterTabs.length > 2 && <div className="inbox-toolbar">
            <div className="inbox-tabs" role="tablist" aria-label="Filter inbox items">
              {filterTabs.map(([tabId, label]) => (
                <button
                  key={tabId}
                  type="button"
                  role="tab"
                  aria-selected={filter === tabId}
                  className={`inbox-tab ${filter === tabId ? 'active' : ''}`}
                  onClick={() => setFilter(tabId)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>}

          {loading && !hasLoadedSnapshot && visibleCount === 0 ? (
            <div className="inbox-empty" role="status">
              <LoaderCircle size={24} className="spin" />
              <p>Loading your inbox…</p>
            </div>
          ) : visibleCount === 0 ? (
            <div className="inbox-empty" data-testid="inbox-empty-state">
              <Inbox size={28} />
              <h3>Inbox zero.</h3>
              <p>
                No new briefings or tool suggestions are waiting right now.
              </p>
            </div>
          ) : (
            <div className="inbox-list">
              {showWorkers &&
                workerProposals.map(item => {
                  const isItemBusy = busyKey === `worker:${item.proposalId}` || batchBusy;
                  const rawContent =
                    typeof item.recordData?.content === 'string' && item.recordData.content.trim()
                      ? item.recordData.content
                      : item.summary;
                  const formatted = formatWorkerReportText(rawContent);
                  const fallbackSummary = formatWorkerReportText(item.summary);
                  const displayTitle = formatted.title || fallbackSummary.title || item.title;
                  const displayBody = formatted.body || fallbackSummary.body || item.summary;
                  return (
                    <article
                      key={`worker-${item.proposalId}`}
                      className="inbox-card"
                      data-testid={`inbox-worker-proposal-${item.proposalId}`}
                    >
                      <div className="inbox-card-top">
                        <div className="inbox-badges">
                          <span className="inbox-source-pill">
                            <Cpu size={11} /> @{item.workerName || 'Atlas'} · Briefing
                          </span>
                        </div>
                        <span style={{ fontSize: '11px', color: 'var(--ink-3)' }}>
                          {item.createdAt ? new Date(item.createdAt).toLocaleString() : ''}
                        </span>
                      </div>

                      <h3>{displayTitle}</h3>
                      <div
                        className="inbox-card-body"
                        style={{
                          whiteSpace: 'pre-wrap',
                          lineHeight: 1.6,
                          maxHeight: '420px',
                          overflowY: 'auto',
                          padding: '10px 12px',
                          background: 'var(--surface-2)',
                          borderRadius: '8px',
                          border: '1px solid var(--line)',
                        }}
                      >
                        {displayBody}
                      </div>

                      <div className="inbox-card-actions">
                        <button
                          type="button"
                          className="button primary"
                          disabled={isItemBusy}
                          onClick={() => void handleApproveWorker(item)}
                        >
                          {isItemBusy ? (
                            <LoaderCircle size={13} className="spin" />
                          ) : (
                            <Check size={13} />
                          )}
                          Save to My Data
                        </button>
                        <button
                          type="button"
                          className="button secondary"
                          disabled={isItemBusy}
                          onClick={() => void handleDismissWorker(item)}
                        >
                          <X size={13} /> Done / Dismiss
                        </button>
                      </div>
                    </article>
                  );
                })}

              {showConnectors &&
                connectorProposals.map(item => {
                  const isItemBusy = busyKey === `conn:${item.proposalId}` || batchBusy;
                  const domain = verifiedDomainLabel(item.memory.provenance?.verifiedOrigin);
                  const toolName =
                    item.memory.provenance?.displayName ||
                    item.memory.provenance?.clientId ||
                    'Connected tool';
                  return (
                    <article
                      key={`conn-${item.proposalId}`}
                      className="inbox-card"
                      data-testid={`inbox-connector-proposal-${item.proposalId}`}
                    >
                      <div className="inbox-card-top">
                        <div className="inbox-badges">
                          <span className="inbox-source-pill">
                            <Plug size={11} /> Connector · {toolName}
                          </span>
                          {domain ? (
                            <span className="inbox-verified-pill">
                              <ShieldCheck size={11} /> Verified domain: {domain}
                            </span>
                          ) : (
                            <span className="inbox-unverified-pill">
                              <AlertTriangle size={11} /> Unverified tool
                            </span>
                          )}
                        </div>
                      </div>

                      <h3>Suggested Memory ({item.memory.kind || item.memory.category || 'fact'})</h3>
                      <p className="inbox-card-body">{item.memory.content}</p>

                      <div className="inbox-card-actions">
                        <button
                          type="button"
                          className="button primary"
                          disabled={isItemBusy}
                          onClick={() => void handleApproveConnector(item)}
                        >
                          {isItemBusy ? (
                            <LoaderCircle size={13} className="spin" />
                          ) : (
                            <Check size={13} />
                          )}
                          Approve &amp; Save
                        </button>
                        <button
                          type="button"
                          className="button secondary"
                          disabled={isItemBusy}
                          onClick={() => void handleDismissConnector(item)}
                        >
                          <X size={13} /> Dismiss
                        </button>
                      </div>
                    </article>
                  );
                })}

              {showDrafts &&
                preparedDrafts.map(draft => {
                  const isItemBusy = busyKey === `draft:${draft.draftId}` || batchBusy;
                  const title = recordTitle(draft.data) ?? typeLabel(draft.path);
                  const facts = recordFacts(draft.data, undefined, { summary: false, limit: 8 });
                  return (
                    <article
                      key={`draft-${draft.draftId}`}
                      className="inbox-card"
                      data-testid={`inbox-module-draft-${draft.draftId}`}
                    >
                      <div className="inbox-card-top">
                        <div className="inbox-badges">
                          <span className="inbox-source-pill">
                            <FileCode2 size={11} /> {formatProtocolLabel(draft.protocol)} · {typeLabel(draft.path)}
                          </span>
                        </div>
                      </div>

                      <h3>{title}</h3>
                      {facts.length > 0 ? (
                        <dl className="record-fields" style={{ margin: '6px 0 10px' }}>
                          {facts.map(fact => (
                            <div key={fact.key}>
                              <dt>{fact.label}</dt>
                              <dd>{fact.value}</dd>
                            </div>
                          ))}
                        </dl>
                      ) : (
                        <p className="inbox-card-body">No displayable fields.</p>
                      )}
                      <details style={{ marginBottom: '10px', fontSize: '12px', color: 'var(--ink-3)' }}>
                        <summary style={{ cursor: 'pointer' }}>Raw fields</summary>
                        <pre className="inbox-card-pre">{JSON.stringify(draft.data, null, 2)}</pre>
                      </details>

                      <div className="inbox-card-actions">
                        <button
                          type="button"
                          className="button primary"
                          disabled={isItemBusy}
                          onClick={() => void handleApproveDraft(draft)}
                        >
                          {isItemBusy ? (
                            <LoaderCircle size={13} className="spin" />
                          ) : (
                            <Check size={13} />
                          )}
                          Save
                        </button>
                        {onOpenModule && (
                          <button
                            type="button"
                            className="button secondary"
                            disabled={isItemBusy}
                            onClick={() => onOpenModule(draft.protocol)}
                          >
                            <ExternalLink size={13} /> Open collection
                          </button>
                        )}
                        <button
                          type="button"
                          className="button secondary"
                          disabled={isItemBusy}
                          onClick={() => void handleDismissDraft(draft)}
                        >
                          <X size={13} /> Dismiss
                        </button>
                      </div>
                    </article>
                  );
                })}

            </div>
          )}
        </>
      )}
    </section>
  );
}

export default InboxPanel;
