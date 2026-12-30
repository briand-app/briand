import { useCallback, useEffect, useRef, useState } from 'react';
import { BRIAND_AGENT_SKILL_MD, BRIAND_SHORT_INSTRUCTIONS } from '@briand/shared/briand-skill';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { ChevronDown, Copy, Download, LoaderCircle, Plug, ShieldCheck, Sparkles } from 'lucide-react';
import { ApiError, type Memory } from '../api.js';
import { gatewayApi } from '../approval-service';
import {
  browserBackground,
  isConfidentialWorkspaceStopped,
  subscribeWorkspaceReady,
  WORKSPACE_STOPPED_MESSAGE,
} from '../background-client';
import { watchChanges } from '../change-stream';
import { getConfidentialMcpUrl, isKeyLockerEnabled } from '../confidential/config';
import { needsKeyLockerMcpWake } from '../confidential/key-locker-client';
import { useKeyLockerEnrollAction, useKeyLockerLiveStatus } from '../confidential/KeyLockerSettingsSection';
import { browserData } from '../enbox';
import { isConnectCancelledError } from '../error-text';
import { MemorySuggestionCard } from '../memory/MemorySuggestionCard';
import { EmptyState, PageHeader, errorText } from '../shared/ui';
import { withApprovalReason } from '../wallet-approval';
import { ConnectorCard } from './ConnectorCard';
import { ConnectorQuickConnect } from './ConnectorQuickConnect';
import type { SetupTarget } from './ToolIcon';
import { ConnectorSetupCard, CopyLabel } from './ConnectorSetupCard';
import {
  type ConnectorConnectionBundle,
  type ConnectorsApiResponse,
  buildConfidentialSetupBundle,
  copyTextToClipboard,
  downloadMarkdownFile,
  formatProtocolLabel,
} from './connector-helpers';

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
  keyLockerReady?: boolean;
  mcpReady?: boolean;
  onConnect: () => void;
  onOpenSettings?: () => void;
  onConfirmMemory: (memory: Memory) => void;
  onDismissMemory: (memory: Memory) => void;
}

export function ConnectorPanel({
  ownerDid,
  connected,
  memories,
  keyLockerReady,
  mcpReady,
  onConnect,
  onOpenSettings,
  onConfirmMemory,
  onDismissMemory,
}: ConnectorPanelProps) {
  const mcpAvailable = mcpReady === true;
  const mcpUnavailable = mcpReady === false;
  const keyLockerEnabled = Boolean(keyLockerReady) || isKeyLockerEnabled();
  const {
    optOut: klOptOut,
    needsReenroll: klNeedsReenroll,
    status: klStatus,
  } = useKeyLockerLiveStatus(ownerDid, keyLockerReady);
  const keyLockerEnroll = useKeyLockerEnrollAction(ownerDid);
  const needsMcpWakeSetup =
    mcpAvailable &&
    connected &&
    Boolean(ownerDid) &&
    needsKeyLockerMcpWake({ keyLockerEnabled, optOut: klOptOut, status: klStatus });
  const [connectors, setConnectors] = useState<ConnectorRegistrationEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokingModuleKey, setRevokingModuleKey] = useState<string | null>(null);
  const [grantingEntryId, setGrantingEntryId] = useState<string | null>(null);
  const [grantBusyEntryId, setGrantBusyEntryId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const publicSetup = mcpAvailable ? buildConfidentialSetupBundle(undefined, getConfidentialMcpUrl()) : null;
  const setupTrigger = useRef<HTMLElement | null>(null);
  const [activeConnection, setActiveConnection] = useState<{
    connector: SetupTarget;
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

  async function handleOpenConnectionSetup(target: SetupTarget, options?: { openUrl?: string }) {
    if (!publicSetup) {
      setError('Connection setup details are not available yet. Try refreshing.');
      return;
    }
    setError('');
    setupTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setActiveConnection({ connector: target, connection: publicSetup });
    setSetupCopied(await copyValue(`quick-${target.clientId}`, publicSetup.mcpUrl));
    if (options?.openUrl && typeof window !== 'undefined') {
      window.open(options.openUrl, '_blank', 'noopener,noreferrer');
    }
  }

  useEffect(() => {
    if (!connected || !ownerDid) {
      setConnectors([]);
      setActiveConnection(null);
      setLoading(false);
      return;
    }
    let active = true;
    let gen = 0;
    const load = async () => {
      const currentGen = ++gen;
      const isCurrent = () => active && gen === currentGen && browserData.getSnapshot().did === ownerDid;
      if (isConfidentialWorkspaceStopped(ownerDid)) {
        setError(WORKSPACE_STOPPED_MESSAGE);
        setLoading(false);
        return;
      }
      setLoading(true);
      setError('');
      try {
        const data = await gatewayApi<ConnectorsApiResponse>('/connectors', {}, ownerDid);
        if (!isCurrent()) return;
        setConnectors(Array.isArray(data.connectors) ? data.connectors : []);
      } catch (err) {
        if (!isCurrent()) return;
        if (err instanceof ApiError && err.status === 404) {
          setConnectors([]);
          setError('');
        } else {
          setError(errorText(err));
        }
      } finally {
        if (isCurrent()) setLoading(false);
      }
    };
    void load();
    const unwatch = watchChanges(ownerDid, 'connectors', () => void load());
    const unwatchBg = subscribeWorkspaceReady(ownerDid, () => void load());
    return () => {
      active = false;
      unwatch();
      unwatchBg();
    };
  }, [connected, ownerDid]);

  async function handleRevokeModule(entryId: string, moduleUri: string) {
    if (!ownerDid || browserData.getSnapshot().did !== ownerDid) return;
    setRevokingModuleKey(`${entryId}:${moduleUri}`);
    setError('');
    try {
      const res = await gatewayApi<{ connector: ConnectorRegistrationEntry }>(
        `/connectors/${encodeURIComponent(entryId)}/modules/revoke`,
        { method: 'POST', body: JSON.stringify({ module: moduleUri }) },
        ownerDid,
      );
      if (browserData.getSnapshot().did !== ownerDid) return;
      setConnectors(prev => replaceConnector(prev, entryId, res.connector));
    } catch (err) {
      if (browserData.getSnapshot().did === ownerDid) setError(errorText(err));
    } finally {
      setRevokingModuleKey(null);
    }
  }

  async function handleGrantModule(conn: ConnectorRegistrationEntry, moduleUri: string, access: 'read' | 'write') {
    if (!ownerDid || !moduleUri || browserData.getSnapshot().did !== ownerDid) return;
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
      if (browserData.getSnapshot().did !== ownerDid) return;
      const res = await gatewayApi<{ connector: ConnectorRegistrationEntry }>(
        `/connectors/${encodeURIComponent(conn.entryId)}/modules/grant`,
        { method: 'POST', body: JSON.stringify({ module: moduleUri, access }) },
        ownerDid,
      );
      if (browserData.getSnapshot().did !== ownerDid) return;
      setConnectors(prev => replaceConnector(prev, conn.entryId, res.connector));
      setGrantingEntryId(prev => (prev === conn.entryId ? null : prev));
    } catch (err) {
      if (browserData.getSnapshot().did === ownerDid) {
        setError(
          isConnectCancelledError(err) ? 'Wallet approval wasn’t completed. Try again when ready.' : errorText(err),
        );
      }
    } finally {
      setGrantBusyEntryId(null);
    }
  }

  async function handleRevoke(entryId: string) {
    if (!ownerDid || browserData.getSnapshot().did !== ownerDid) return;
    setRevokingId(entryId);
    setError('');
    try {
      const res = await gatewayApi<{ connector: ConnectorRegistrationEntry }>(
        `/connectors/${encodeURIComponent(entryId)}/revoke`,
        { method: 'POST', body: '{}' },
        ownerDid,
      );
      if (browserData.getSnapshot().did !== ownerDid) return;
      setConnectors(prev => replaceConnector(prev, entryId, res.connector));
      setActiveConnection(prev => (prev?.connector.clientId === res.connector.clientId ? null : prev));
    } catch (err) {
      if (browserData.getSnapshot().did === ownerDid) setError(errorText(err));
    } finally {
      setRevokingId(null);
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
        isCopied={copiedKey === `quick-${conn.clientId}`}
        onStartGrant={entryId => {
          setGrantingEntryId(entryId);
          setError('');
        }}
        onCancelGrant={() => setGrantingEntryId(null)}
        onGrantModule={(target, moduleUri, access) => void handleGrantModule(target, moduleUri, access)}
        onRevokeModule={(entryId, moduleUri) => void handleRevokeModule(entryId, moduleUri)}
        onOpenSetup={mcpAvailable ? target => void handleOpenConnectionSetup(target) : undefined}
        onRevoke={entryId => void handleRevoke(entryId)}
      />
    );
  }

  return (
    <section className="page" aria-label="Connected tools">
      <PageHeader
        section="connections"
        title="Connected tools"
        description="Choose which tools can use your saved information. You can change or remove access anytime."
      />
      {error && (
        <p className="inline-error page-error" role="alert">
          {error}
        </p>
      )}
      {needsMcpWakeSetup && (
        <div
          className="notice-banner page-banner background-access-banner"
          role="status"
          data-testid="confidential-mcp-wake-notice"
        >
          <span>
            {klOptOut
              ? 'Background access is paused in Settings — connected tools can only reach Private Briand while this tab is open.'
              : klNeedsReenroll
                ? 'Background access was turned off (Key Locker restarted or your permission expired). Reconnect so connected tools keep working while your browser is closed.'
                : 'Enable background access so connected AI tools (Claude, ChatGPT, Cursor) can reach Private Briand 24/7 even when your browser is closed.'}
          </span>
          {klOptOut ? (
            onOpenSettings && (
              <button type="button" className="button secondary small" onClick={onOpenSettings}>
                Open Settings
              </button>
            )
          ) : (
            <button
              type="button"
              className="button primary small"
              data-testid="connectors-enable-background-button"
              disabled={keyLockerEnroll.busy}
              onClick={() => void keyLockerEnroll.enroll()}
            >
              {keyLockerEnroll.busy
                ? 'Waiting for wallet…'
                : klNeedsReenroll
                  ? 'Reconnect'
                  : 'Enable background access'}
            </button>
          )}
          {keyLockerEnroll.error && (
            <span className="inline-error background-access-banner-error" role="alert">
              {keyLockerEnroll.error}
            </span>
          )}
        </div>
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
                {agentSuggestions.map(suggestion => (
                  <MemorySuggestionCard
                    key={suggestion.id}
                    memory={suggestion}
                    variant="connector"
                    onConfirm={onConfirmMemory}
                    onDismiss={onDismissMemory}
                  />
                ))}
              </div>
            </section>
          )}
          {mcpAvailable ? (
            <ConnectorQuickConnect
              publicSetup={publicSetup}
              activeConnectors={activeConnectors}
              copiedKey={copiedKey}
              onCopy={(key, text) => void copyValue(key, text)}
              onOpenConnectionSetup={(target, opts) => void handleOpenConnectionSetup(target, opts)}
            >
              {activeConnection && (
                <ConnectorSetupCard
                  connector={activeConnection.connector}
                  connection={activeConnection.connection}
                  setupCopied={setupCopied}
                  copiedKey={copiedKey}
                  onCopy={(key, text) => void copyValue(key, text)}
                  onDismiss={() => {
                    setupTrigger.current?.focus();
                    setActiveConnection(null);
                    setSetupCopied(false);
                  }}
                />
              )}
            </ConnectorQuickConnect>
          ) : mcpUnavailable ? (
            <div className="notice-banner page-banner" role="status" data-testid="mcp-unavailable-notice">
              <span>
                External tool connections (MCP) are not available yet. You can still review or disconnect any previously
                connected tools below.
              </span>
            </div>
          ) : null}
          {connectors.length > 0 && (
            <section className="page-section" aria-labelledby="connected-heading">
              <div className="section-heading">
                <div>
                  <h2 id="connected-heading">Connected ({activeConnectors.length})</h2>
                  <p>Check what each tool can see. Disconnecting stops access immediately.</p>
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
          {mcpAvailable && (
            <section className="page-section" aria-labelledby="more-heading">
              <div className="section-heading">
                <h2 id="more-heading">More options</h2>
              </div>
              <AgentSkillCard copiedKey={copiedKey} onCopy={(key, text) => void copyValue(key, text)} />
            </section>
          )}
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
