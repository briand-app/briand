import { useCallback, useEffect, useState } from 'react';
import { BRIAND_AGENT_SKILL_MD, BRIAND_SHORT_INSTRUCTIONS } from '@briand/shared/briand-skill';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { isConnectDeniedError } from '@enbox/auth';
import { ChevronDown, Copy, Download, LoaderCircle, Plug, ShieldCheck, Sparkles } from 'lucide-react';
import type { Memory } from '../api.js';
import { confirmPreparedConnectorDraft, confirmStagedConnectorMemory, gatewayApi } from '../approval-service.js';
import { browserBackground } from '../background-client';
import { watchChanges } from '../change-stream';
import { EmptyState, PageHeader, errorText } from '../shared/ui';
import { withApprovalReason } from '../wallet-approval';
import { ConnectorCard } from './ConnectorCard';
import { ConnectorEnrollForm } from './ConnectorEnrollForm';
import { ConnectorQuickConnect } from './ConnectorQuickConnect';
import { ConnectorReviewSection } from './ConnectorReviewSection';
import { ConnectorSetupCard, CopyLabel } from './ConnectorSetupCard';
import {
  CONNECT_CANCELLED,
  type ConnectorConnectionBundle,
  type ConnectorReplacementImpact,
  type ConnectorsApiResponse,
  type PreparedModuleDraft,
  type QuickConnectPreset,
  copyTextToClipboard,
  downloadMarkdownFile,
  formatProtocolLabel,
} from './connector-helpers';

function upsertConnector(
  list: ConnectorRegistrationEntry[],
  next: ConnectorRegistrationEntry,
): ConnectorRegistrationEntry[] {
  return [next, ...list.filter(item => item.entryId !== next.entryId)];
}

function replaceConnector(
  list: ConnectorRegistrationEntry[],
  entryId: string,
  next: ConnectorRegistrationEntry,
): ConnectorRegistrationEntry[] {
  return list.map(item => (item.entryId === entryId ? next : item));
}

function AgentSkillCard({
  copiedKey,
  onCopy,
}: {
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
}) {
  return (
    <details className="collapsible" data-testid="connector-default-instructions-card">
      <summary>
        <Sparkles size={18} />
        <span>
          Install the Briand Agent Skill (<code>SKILL.md</code>)
          <small>Optional skill for Claude Code, Cursor, Codex, Claude, and ChatGPT.</small>
        </span>
        <ChevronDown size={16} className="chevron" />
      </summary>
      <div className="collapsible-body">
        <p className="field-hint">
          Connected tools already receive Briand's core instructions. For consistent recall, structured saves (
          <code>protocol_list</code> → <code>record_prepare</code>), and approval-link follow-up across every new chat,
          drop this <code>SKILL.md</code> into your agent's skills directory (for example
          <code>~/.claude/skills/briand/SKILL.md</code> or <code>.cursor/skills/briand/SKILL.md</code>) or paste it into
          Claude or ChatGPT custom instructions.
        </p>
        <pre className="code-block">{BRIAND_AGENT_SKILL_MD}</pre>
        <div className="card-actions">
          <button
            type="button"
            className="button secondary"
            onClick={() => onCopy('short-instructions', BRIAND_SHORT_INSTRUCTIONS)}
          >
            <Copy size={15} />{' '}
            <CopyLabel copiedKey={copiedKey} copyKey="short-instructions" idle="Copy short instructions" />
          </button>
          <button
            type="button"
            className="button secondary"
            onClick={() => onCopy('default-prompt-snippet', BRIAND_AGENT_SKILL_MD)}
          >
            <Copy size={15} /> <CopyLabel copiedKey={copiedKey} copyKey="default-prompt-snippet" idle="Copy SKILL.md" />
          </button>
          <button
            type="button"
            className="button secondary"
            onClick={() => downloadMarkdownFile('SKILL.md', BRIAND_AGENT_SKILL_MD)}
          >
            <Download size={15} /> Download SKILL.md
          </button>
        </div>
      </div>
    </details>
  );
}

export interface ConnectorPanelProps {
  ownerDid?: string;
  connected: boolean;
  memories: Memory[];
  onConnect: () => void;
  onConfirmMemory: (memory: Memory) => void;
  onDismissMemory: (memory: Memory) => void;
  onMemorySaved?: () => void;
}

export function ConnectorPanel({
  ownerDid,
  connected,
  memories,
  onConnect,
  onConfirmMemory,
  onDismissMemory,
  onMemorySaved,
}: ConnectorPanelProps) {
  const [connectors, setConnectors] = useState<ConnectorRegistrationEntry[]>([]);
  const [serverProposals, setServerProposals] = useState<Memory[]>([]);
  const [proposalIdMap, setProposalIdMap] = useState<Record<string, string>>({});
  const [preparedDrafts, setPreparedDrafts] = useState<PreparedModuleDraft[]>([]);
  const [loading, setLoading] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokingModuleKey, setRevokingModuleKey] = useState<string | null>(null);
  const [grantingEntryId, setGrantingEntryId] = useState<string | null>(null);
  const [grantBusyEntryId, setGrantBusyEntryId] = useState<string | null>(null);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [error, setError] = useState('');

  const [enrollScopes, setEnrollScopes] = useState<string[]>([
    'memory:read',
    'memory:propose',
    'module:read',
    'module:prepare',
    'apps:manage',
    'offline_access',
  ]);
  const [enrollMemoryScopes, setEnrollMemoryScopes] = useState<string[]>([
    'fact',
    'preference',
    'decision',
    'constraint',
  ]);

  const [quickBusyClientId, setQuickBusyClientId] = useState<string | null>(null);
  const [publicSetup, setPublicSetup] = useState<ConnectorConnectionBundle | null>(null);
  const [impactsByClient, setImpactsByClient] = useState<Record<string, ConnectorReplacementImpact>>({});
  const [connectionBundlesByClient, setConnectionBundlesByClient] = useState<Record<string, ConnectorConnectionBundle>>(
    {},
  );
  const [activeConnection, setActiveConnection] = useState<{
    connector: ConnectorRegistrationEntry;
    connection: ConnectorConnectionBundle;
  } | null>(null);
  const [setupCopied, setSetupCopied] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const copyValue = useCallback(async (key: string, text: string): Promise<boolean> => {
    const copied = await copyTextToClipboard(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(prev => (prev === key ? null : prev)), 2800);
    return copied;
  }, []);

  const handleWalletEnrolled = useCallback(
    (connector: ConnectorRegistrationEntry, connection?: ConnectorConnectionBundle) => {
      setConnectors(prev => upsertConnector(prev, connector));
      if (connection) {
        setActiveConnection({ connector, connection });
      }
    },
    [],
  );

  async function handleQuickConnect(preset: QuickConnectPreset) {
    setQuickBusyClientId(preset.clientId);
    setError('');
    try {
      const res = await gatewayApi<{
        connector: ConnectorRegistrationEntry;
        connection: ConnectorConnectionBundle;
      }>(
        '/connectors/enroll',
        {
          method: 'POST',
          body: JSON.stringify({
            clientId: preset.clientId,
            displayName: preset.displayName,
            allowedProtocols: [ASSISTANT_PROTOCOL_URI],
            allowedMemoryScopes: enrollMemoryScopes,
            grantedScopes: enrollScopes,
          }),
        },
        ownerDid,
      );
      setConnectors(prev => upsertConnector(prev, res.connector));
      if (res.connection) {
        setConnectionBundlesByClient(prev => ({
          ...prev,
          [res.connector.clientId]: res.connection,
        }));
        setActiveConnection({ connector: res.connector, connection: res.connection });
        const copied = await copyValue(`quick-${preset.clientId}`, res.connection.mcpUrl);
        setSetupCopied(copied);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setQuickBusyClientId(null);
    }
  }

  async function handleOpenConnectionSetup(conn: ConnectorRegistrationEntry, options?: { openUrl?: string }) {
    const cached = connectionBundlesByClient[conn.clientId];
    if (cached) {
      setActiveConnection({ connector: conn, connection: cached });
      const copied = await copyValue(`quick-${conn.clientId}`, cached.mcpUrl);
      setSetupCopied(copied);
      if (options?.openUrl && typeof window !== 'undefined') {
        window.open(options.openUrl, '_blank', 'noopener,noreferrer');
      }
    }
    setQuickBusyClientId(conn.clientId);
    setError('');
    try {
      const res = await gatewayApi<{
        connector: ConnectorRegistrationEntry;
        connection: ConnectorConnectionBundle;
      }>(
        `/connectors/${encodeURIComponent(conn.entryId)}/token`,
        {
          method: 'POST',
          body: '{}',
        },
        ownerDid,
      );
      if (res.connection) {
        setConnectionBundlesByClient(prev => ({
          ...prev,
          [res.connector.clientId]: res.connection,
        }));
        setActiveConnection({ connector: res.connector, connection: res.connection });
        if (!cached) {
          const copied = await copyValue(`quick-${conn.clientId}`, res.connection.mcpUrl);
          setSetupCopied(copied);
        }
      }
    } catch (err) {
      if (!cached) {
        setError(errorText(err));
      }
    } finally {
      setQuickBusyClientId(null);
    }
  }

  const loadConnectors = useCallback(async () => {
    if (!connected || !ownerDid) {
      setConnectors([]);
      setServerProposals([]);
      setProposalIdMap({});
      setPreparedDrafts([]);
      return;
    }
    setLoading(true);
    setError('');
    try {
      // List connectors without minting bearer tokens on page load or SSE refreshes;
      // setup links are minted on demand via POST /connectors/:entryId/token.
      const data = await gatewayApi<ConnectorsApiResponse>('/connectors');
      setConnectors(Array.isArray(data.connectors) ? data.connectors : []);
      if (data.setup) setPublicSetup(data.setup);
      if (data.impacts && typeof data.impacts === 'object') {
        setImpactsByClient(data.impacts);
      }
      if (data.connections && typeof data.connections === 'object') {
        setConnectionBundlesByClient(prev => ({
          ...prev,
          ...data.connections,
        }));
      }
      if (Array.isArray(data.serverProposals)) {
        const nextMap: Record<string, string> = {};
        const nextMemories: Memory[] = [];
        for (const sp of data.serverProposals) {
          if (sp.status === 'pending' && sp.memory) {
            nextMap[sp.memory.id] = sp.proposalId;
            nextMemories.push(sp.memory);
          }
        }
        setProposalIdMap(nextMap);
        setServerProposals(nextMemories);
      } else {
        setProposalIdMap({});
        setServerProposals(Array.isArray(data.unreviewedProposals) ? data.unreviewedProposals : []);
      }
      setPreparedDrafts(
        Array.isArray(data.preparedDrafts) ? data.preparedDrafts.filter(d => d.status === 'pending') : [],
      );
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [connected, ownerDid]);

  useEffect(() => {
    void loadConnectors();
  }, [loadConnectors]);

  // New enrollments, revocations and queued suggestions appear without a reload.
  useEffect(
    () => (connected && ownerDid ? watchChanges(ownerDid, 'connectors', () => void loadConnectors()) : undefined),
    [loadConnectors, connected, ownerDid],
  );

  async function handleRevokeModule(entryId: string, moduleUri: string) {
    const busyKey = `${entryId}:${moduleUri}`;
    setRevokingModuleKey(busyKey);
    setError('');
    try {
      const res = await gatewayApi<{ connector: ConnectorRegistrationEntry }>(
        `/connectors/${encodeURIComponent(entryId)}/modules/revoke`,
        {
          method: 'POST',
          body: JSON.stringify({ module: moduleUri }),
        },
        ownerDid,
      );
      setConnectors(prev => replaceConnector(prev, entryId, res.connector));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setRevokingModuleKey(null);
    }
  }

  async function handleGrantModule(conn: ConnectorRegistrationEntry, moduleUri: string, access: 'read' | 'write') {
    if (!ownerDid || !moduleUri) return;
    setGrantBusyEntryId(conn.entryId);
    setError('');
    const label =
      PROTOCOL_CATALOG.find(item => item.definition.module === moduleUri)?.label ?? formatProtocolLabel(moduleUri);
    try {
      await withApprovalReason(
        {
          purpose: `Let ${conn.displayName} ${access === 'write' ? 'read and save' : 'read'} ${label} through Briand.`,
        },
        () => browserBackground.authorize([moduleUri], true, access),
      );
    } catch (err) {
      if (isConnectDeniedError(err) || (err instanceof Error && err.message === CONNECT_CANCELLED)) {
        setError('Wallet approval wasn’t completed. Try again when ready.');
      } else {
        setError(errorText(err));
      }
      setGrantBusyEntryId(null);
      return;
    }
    try {
      const res = await gatewayApi<{ connector: ConnectorRegistrationEntry }>(
        `/connectors/${encodeURIComponent(conn.entryId)}/modules/grant`,
        {
          method: 'POST',
          body: JSON.stringify({ module: moduleUri, access }),
        },
        ownerDid,
      );
      setConnectors(prev => replaceConnector(prev, conn.entryId, res.connector));
      setGrantingEntryId(prev => (prev === conn.entryId ? null : prev));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setGrantBusyEntryId(null);
    }
  }

  async function handleRevoke(entryId: string) {
    setRevokingId(entryId);
    setError('');
    try {
      const res = await gatewayApi<{ connector: ConnectorRegistrationEntry }>(
        `/connectors/${encodeURIComponent(entryId)}/revoke`,
        {
          method: 'POST',
          body: '{}',
        },
        ownerDid,
      );
      setConnectors(prev => replaceConnector(prev, entryId, res.connector));
      setConnectionBundlesByClient(prev => {
        if (!prev[res.connector.clientId]) return prev;
        const next = { ...prev };
        delete next[res.connector.clientId];
        return next;
      });
      setActiveConnection(prev => (prev?.connector.entryId === entryId ? null : prev));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setRevokingId(null);
    }
  }

  async function handleConfirmServerProposal(suggestion: Memory) {
    if (!ownerDid) return;
    const proposalId = proposalIdMap[suggestion.id] || suggestion.id;
    setBusyItemId(suggestion.id);
    setError('');
    try {
      await confirmStagedConnectorMemory({
        ownerDid,
        proposalId,
        memory: suggestion,
      });

      setServerProposals(prev => prev.filter(item => item.id !== suggestion.id));
      onMemorySaved?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyItemId(null);
    }
  }

  async function handleDismissServerProposal(suggestion: Memory) {
    const proposalId = proposalIdMap[suggestion.id] || suggestion.id;
    setBusyItemId(suggestion.id);
    setError('');
    try {
      await gatewayApi(`/connectors/proposals/${encodeURIComponent(proposalId)}/verdict`, {
        method: 'POST',
        body: JSON.stringify({ verdict: 'dismissed' }),
      });
      setServerProposals(prev => prev.filter(item => item.id !== suggestion.id));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyItemId(null);
    }
  }

  async function handleSavePreparedDraft(draft: PreparedModuleDraft) {
    setBusyItemId(draft.draftId);
    setError('');
    try {
      await confirmPreparedConnectorDraft(draft);
      setPreparedDrafts(prev => prev.filter(d => d.draftId !== draft.draftId));
      onMemorySaved?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyItemId(null);
    }
  }

  async function handleDismissPreparedDraft(draft: PreparedModuleDraft) {
    setBusyItemId(draft.draftId);
    setError('');
    try {
      await gatewayApi(`/connectors/drafts/${encodeURIComponent(draft.draftId)}/verdict`, {
        method: 'POST',
        body: JSON.stringify({ verdict: 'dismissed' }),
      });
      setPreparedDrafts(prev => prev.filter(d => d.draftId !== draft.draftId));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyItemId(null);
    }
  }

  const memoryIds = new Set(memories.map(m => m.id));
  const combinedSuggestions = [
    ...memories.filter(m => m.status === 'unreviewed' && m.originClass === 'agent'),
    ...serverProposals.filter(sp => !memoryIds.has(sp.id)),
  ];

  const activeConnectors = connectors.filter(c => !c.revokedAt);
  const revokedConnectors = connectors.filter(c => !!c.revokedAt);

  function renderConnectorCard(conn: ConnectorRegistrationEntry, revoked = false) {
    return (
      <ConnectorCard
        key={conn.entryId}
        conn={conn}
        revoked={revoked}
        isRevoking={revokingId === conn.entryId}
        revokingModuleKey={revokingModuleKey}
        isGranting={grantingEntryId === conn.entryId}
        isGrantBusy={grantBusyEntryId === conn.entryId}
        isQuickBusy={quickBusyClientId === conn.clientId}
        isCopied={copiedKey === `quick-${conn.clientId}`}
        onStartGrant={entryId => {
          setGrantingEntryId(entryId);
          setError('');
        }}
        onCancelGrant={() => setGrantingEntryId(null)}
        onGrantModule={(target, moduleUri, access) => void handleGrantModule(target, moduleUri, access)}
        onRevokeModule={(entryId, moduleUri) => void handleRevokeModule(entryId, moduleUri)}
        onOpenSetup={target => void handleOpenConnectionSetup(target)}
        onRevoke={entryId => void handleRevoke(entryId)}
      />
    );
  }

  return (
    <section className="page" aria-label="Connected tools">
      <PageHeader
        title="Connected tools"
        description="Let Claude, ChatGPT and your code editor use Briand and your memory. You decide what each tool can see, and you can disconnect it at any time."
      />
      {error && (
        <p className="inline-error page-error" role="alert">
          {error}
        </p>
      )}
      {!connected ? (
        <EmptyState
          icon={<Plug size={24} />}
          title="Connect your wallet first"
          action={
            <button className="button primary" onClick={onConnect}>
              Connect wallet
            </button>
          }
        >
          Once your Enbox Wallet is connected you can link Claude, ChatGPT and other tools here.
        </EmptyState>
      ) : loading && !connectors.length ? (
        <div className="loading-state" role="status">
          <LoaderCircle className="spin" size={22} />
          <p>Checking connected tools…</p>
        </div>
      ) : (
        <>
          <ConnectorReviewSection
            suggestions={combinedSuggestions}
            memoryIds={memoryIds}
            preparedDrafts={preparedDrafts}
            busyItemId={busyItemId}
            onConfirmMemory={onConfirmMemory}
            onDismissMemory={onDismissMemory}
            onConfirmServerProposal={s => void handleConfirmServerProposal(s)}
            onDismissServerProposal={s => void handleDismissServerProposal(s)}
            onSavePreparedDraft={d => void handleSavePreparedDraft(d)}
            onDismissPreparedDraft={d => void handleDismissPreparedDraft(d)}
          />
          <ConnectorQuickConnect
            publicSetup={publicSetup}
            activeConnectors={activeConnectors}
            connectionBundlesByClient={connectionBundlesByClient}
            quickBusyClientId={quickBusyClientId}
            copiedKey={copiedKey}
            onCopy={(key, text) => void copyValue(key, text)}
            onQuickConnect={preset => void handleQuickConnect(preset)}
            onOpenConnectionSetup={(conn, opts) => void handleOpenConnectionSetup(conn, opts)}
          >
            {activeConnection && (
              <ConnectorSetupCard
                connector={activeConnection.connector}
                connection={activeConnection.connection}
                setupCopied={setupCopied}
                copiedKey={copiedKey}
                onCopy={(key, text) => void copyValue(key, text)}
                onDismiss={() => {
                  setActiveConnection(null);
                  setSetupCopied(false);
                }}
              />
            )}
          </ConnectorQuickConnect>
          {connectors.length > 0 && (
            <section className="page-section" aria-labelledby="connected-heading">
              <div className="section-heading">
                <div>
                  <h2 id="connected-heading">Connected ({activeConnectors.length})</h2>
                  <p>What each tool can see. Revoking turns its link off immediately.</p>
                </div>
              </div>
              {activeConnectors.length > 0 ? (
                activeConnectors.map(conn => renderConnectorCard(conn))
              ) : (
                <p className="field-hint">No tools are connected right now.</p>
              )}
              {revokedConnectors.length > 0 && (
                <details className="collapsible">
                  <summary>
                    Disconnected tools ({revokedConnectors.length})<ChevronDown size={16} className="chevron" />
                  </summary>
                  <div className="collapsible-body">
                    {revokedConnectors.map(conn => renderConnectorCard(conn, true))}
                  </div>
                </details>
              )}
            </section>
          )}
          <section className="page-section" aria-labelledby="more-heading">
            <div className="section-heading">
              <h2 id="more-heading">More options</h2>
            </div>

            <AgentSkillCard copiedKey={copiedKey} onCopy={(key, text) => void copyValue(key, text)} />

            <div className="card">
              <p className="field-hint">
                Using another MCP-compatible tool? Approve it with your wallet to give it a scoped connection.
              </p>
              <div className="card-actions">
                <ConnectorEnrollForm
                  activeConnectors={activeConnectors}
                  impactsByClient={impactsByClient}
                  enrollScopes={enrollScopes}
                  enrollMemoryScopes={enrollMemoryScopes}
                  onChangeScopes={setEnrollScopes}
                  onChangeMemoryScopes={setEnrollMemoryScopes}
                  onEnrolled={handleWalletEnrolled}
                  onError={setError}
                />
              </div>
            </div>
          </section>
          <p className="page-footnote">
            <ShieldCheck size={14} /> Connected tools only read collections you approve, never receive your wallet keys,
            and their suggestions wait for your review.
          </p>
        </>
      )}
    </section>
  );
}

export default ConnectorPanel;
