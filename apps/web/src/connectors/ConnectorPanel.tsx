import { useCallback, useEffect, useRef, useState } from 'react';
import { BRIAND_AGENT_SKILL_MD, BRIAND_SHORT_INSTRUCTIONS } from '@briand/shared/briand-skill';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  LoaderCircle,
  Plug,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type { Memory } from '../api.js';
import { gatewayApi } from '../approval-service';
import { browserBackground } from '../background-client';
import { watchChanges } from '../change-stream';
import { browserData } from '../enbox-client';
import { isConnectCancelledError } from '../error-text';
import { EmptyState, PageHeader, errorText } from '../shared/ui';
import { withApprovalReason } from '../wallet-approval';
import { ConnectorCard } from './ConnectorCard';
import { ConnectorEnrollForm } from './ConnectorEnrollForm';
import { ConnectorQuickConnect } from './ConnectorQuickConnect';
import { ConnectorSetupCard, CopyLabel } from './ConnectorSetupCard';
import {
  type ConnectorConnectionBundle,
  type ConnectorReplacementImpact,
  type ConnectorsApiResponse,
  type QuickConnectPreset,
  copyTextToClipboard,
  downloadMarkdownFile,
  formatProtocolLabel,
  verifiedDomainLabel,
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
          <code>protocol_list</code> → <code>records_save</code>), and approval-link follow-up across every new chat,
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
}

export function ConnectorPanel({
  ownerDid,
  connected,
  memories,
  onConnect,
  onConfirmMemory,
  onDismissMemory,
}: ConnectorPanelProps) {
  const [connectors, setConnectors] = useState<ConnectorRegistrationEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokingModuleKey, setRevokingModuleKey] = useState<string | null>(null);
  const [grantingEntryId, setGrantingEntryId] = useState<string | null>(null);
  const [grantBusyEntryId, setGrantBusyEntryId] = useState<string | null>(null);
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

  const mountedRef = useRef(true);
  const ownerRef = useRef(ownerDid);
  ownerRef.current = ownerDid;
  const loadGenRef = useRef(0);
  const bundlesOwnerRef = useRef<string | undefined>(ownerDid);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadGenRef.current++;
    };
  }, []);

  useEffect(() => {
    loadGenRef.current++;
    bundlesOwnerRef.current = ownerDid;
    setConnectors([]);
    setPublicSetup(null);
    setImpactsByClient({});
    setConnectionBundlesByClient({});
    setActiveConnection(null);
    setGrantingEntryId(null);
    setGrantBusyEntryId(null);
    setRevokingId(null);
    setRevokingModuleKey(null);
    setQuickBusyClientId(null);
    setSetupCopied(false);
    setError('');
  }, [ownerDid]);

  const copyValue = useCallback(async (key: string, text: string): Promise<boolean> => {
    const copied = await copyTextToClipboard(text);
    if (mountedRef.current) {
      setCopiedKey(key);
      setTimeout(() => {
        if (mountedRef.current) setCopiedKey(prev => (prev === key ? null : prev));
      }, 2800);
    }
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
    const expected = ownerDid;
    if (!expected || browserData.getSnapshot().did !== expected) return;
    const isSameOwner = () =>
      mountedRef.current && ownerRef.current === expected && browserData.getSnapshot().did === expected;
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
            allowedProtocols: [BRIAND_PROTOCOL_URI],
            allowedMemoryScopes: enrollMemoryScopes,
            grantedScopes: enrollScopes,
          }),
        },
        expected,
      );
      if (!isSameOwner()) return;
      setConnectors(prev => upsertConnector(prev, res.connector));
      if (res.connection) {
        setConnectionBundlesByClient(prev => ({
          ...(bundlesOwnerRef.current === expected ? prev : {}),
          [res.connector.clientId]: res.connection,
        }));
        bundlesOwnerRef.current = expected;
        setActiveConnection({ connector: res.connector, connection: res.connection });
        const copied = await copyValue(`quick-${preset.clientId}`, res.connection.mcpUrl);
        if (isSameOwner()) setSetupCopied(copied);
      }
    } catch (err) {
      if (isSameOwner()) setError(errorText(err));
    } finally {
      if (mountedRef.current && ownerRef.current === expected) setQuickBusyClientId(null);
    }
  }

  async function handleOpenConnectionSetup(conn: ConnectorRegistrationEntry, options?: { openUrl?: string }) {
    const bundle = connectionBundlesByClient[conn.clientId] ?? publicSetup;
    if (!bundle) {
      setError('Connection setup details are not available yet. Try refreshing.');
      return;
    }
    setError('');
    setActiveConnection({ connector: conn, connection: bundle });
    const copied = await copyValue(`quick-${conn.clientId}`, bundle.baseMcpUrl || bundle.mcpUrl);
    if (mountedRef.current) setSetupCopied(copied);
    if (options?.openUrl && typeof window !== 'undefined') {
      window.open(options.openUrl, '_blank', 'noopener,noreferrer');
    }
  }

  const loadConnectors = useCallback(async () => {
    const gen = ++loadGenRef.current;
    if (!connected || !ownerDid) {
      setConnectors([]);
      setPublicSetup(null);
      setImpactsByClient({});
      setConnectionBundlesByClient({});
      setActiveConnection(null);
      setLoading(false);
      return;
    }
    const expected = ownerDid;
    const isCurrent = () =>
      mountedRef.current &&
      loadGenRef.current === gen &&
      ownerRef.current === expected &&
      browserData.getSnapshot().did === expected;
    setLoading(true);
    setError('');
    try {
      const data = await gatewayApi<ConnectorsApiResponse>('/connectors', {}, expected);
      if (!isCurrent()) return;
      setConnectors(Array.isArray(data.connectors) ? data.connectors : []);
      setPublicSetup(data.setup ?? null);
      setImpactsByClient(data.impacts && typeof data.impacts === 'object' ? data.impacts : {});
      if (data.connections && typeof data.connections === 'object') {
        const nextConnections = data.connections;
        setConnectionBundlesByClient(prev => ({
          ...(bundlesOwnerRef.current === expected ? prev : {}),
          ...nextConnections,
        }));
        bundlesOwnerRef.current = expected;
      } else if (bundlesOwnerRef.current !== expected) {
        setConnectionBundlesByClient({});
        bundlesOwnerRef.current = expected;
      }
    } catch (err) {
      if (isCurrent()) setError(errorText(err));
    } finally {
      if (isCurrent()) setLoading(false);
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
    const expected = ownerDid;
    if (!expected || browserData.getSnapshot().did !== expected) return;
    const isSameOwner = () =>
      mountedRef.current && ownerRef.current === expected && browserData.getSnapshot().did === expected;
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
        expected,
      );
      if (!isSameOwner()) return;
      setConnectors(prev => replaceConnector(prev, entryId, res.connector));
    } catch (err) {
      if (isSameOwner()) setError(errorText(err));
    } finally {
      if (mountedRef.current && ownerRef.current === expected) setRevokingModuleKey(null);
    }
  }

  async function handleGrantModule(conn: ConnectorRegistrationEntry, moduleUri: string, access: 'read' | 'write') {
    const expected = ownerDid;
    if (!expected || !moduleUri || browserData.getSnapshot().did !== expected) return;
    const isSameOwner = () =>
      mountedRef.current && ownerRef.current === expected && browserData.getSnapshot().did === expected;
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
      if (!isSameOwner()) return;
    } catch (err) {
      if (isSameOwner()) {
        if (isConnectCancelledError(err)) {
          setError('Wallet approval wasn’t completed. Try again when ready.');
        } else {
          setError(errorText(err));
        }
      }
      if (mountedRef.current && ownerRef.current === expected) setGrantBusyEntryId(null);
      return;
    }
    try {
      const res = await gatewayApi<{ connector: ConnectorRegistrationEntry }>(
        `/connectors/${encodeURIComponent(conn.entryId)}/modules/grant`,
        {
          method: 'POST',
          body: JSON.stringify({ module: moduleUri, access }),
        },
        expected,
      );
      if (!isSameOwner()) return;
      setConnectors(prev => replaceConnector(prev, conn.entryId, res.connector));
      setGrantingEntryId(prev => (prev === conn.entryId ? null : prev));
    } catch (err) {
      if (isSameOwner()) setError(errorText(err));
    } finally {
      if (mountedRef.current && ownerRef.current === expected) setGrantBusyEntryId(null);
    }
  }

  async function handleRevoke(entryId: string) {
    const expected = ownerDid;
    if (!expected || browserData.getSnapshot().did !== expected) return;
    const isSameOwner = () =>
      mountedRef.current && ownerRef.current === expected && browserData.getSnapshot().did === expected;
    setRevokingId(entryId);
    setError('');
    try {
      const res = await gatewayApi<{ connector: ConnectorRegistrationEntry }>(
        `/connectors/${encodeURIComponent(entryId)}/revoke`,
        {
          method: 'POST',
          body: '{}',
        },
        expected,
      );
      if (!isSameOwner()) return;
      setConnectors(prev => replaceConnector(prev, entryId, res.connector));
      setConnectionBundlesByClient(prev => {
        if (!prev[res.connector.clientId]) return prev;
        const next = { ...prev };
        delete next[res.connector.clientId];
        return next;
      });
      setActiveConnection(prev => (prev?.connector.entryId === entryId ? null : prev));
    } catch (err) {
      if (isSameOwner()) setError(errorText(err));
    } finally {
      if (mountedRef.current && ownerRef.current === expected) setRevokingId(null);
    }
  }

  const agentSuggestions = memories.filter(m => m.status === 'unreviewed' && m.originClass === 'agent');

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
          {agentSuggestions.length > 0 && (
            <section className="page-section" aria-labelledby="tool-review-heading">
              <div className="section-heading">
                <div>
                  <h2 id="tool-review-heading">Suggestions awaiting review ({agentSuggestions.length})</h2>
                  <p>Nothing a tool suggests is saved until you confirm it.</p>
                </div>
              </div>
              <div className="memory-list">
                {agentSuggestions.map(suggestion => {
                  const toolName =
                    suggestion.provenance?.displayName || suggestion.provenance?.clientId || 'Connected tool';
                  const verifiedDomain = verifiedDomainLabel(suggestion.provenance?.verifiedOrigin);
                  return (
                    <article
                      key={suggestion.id}
                      className="memory-card needs-review"
                      data-testid={`suggestion-card-${suggestion.id}`}
                    >
                      <div className="suggestion-source">
                        {verifiedDomain ? <ShieldCheck size={13} /> : <ShieldAlert size={13} />}
                        <span>
                          {verifiedDomain
                            ? `Suggested from ${verifiedDomain} (verified)`
                            : `Suggested from ${toolName} (unverified tool)`}
                        </span>
                      </div>
                      <p>{suggestion.content}</p>
                      <div className="memory-footer">
                        <div className="memory-actions">
                          <button
                            type="button"
                            className="memory-confirm-btn"
                            onClick={() => onConfirmMemory(suggestion)}
                          >
                            <Check size={14} /> Confirm
                          </button>
                          <button type="button" onClick={() => onDismissMemory(suggestion)}>
                            <Trash2 size={14} /> Dismiss
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            </section>
          )}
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
                  ownerDid={ownerDid}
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
