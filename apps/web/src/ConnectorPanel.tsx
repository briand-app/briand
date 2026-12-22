import { Fragment, useCallback, useEffect, useState } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  LoaderCircle,
  Plug,
  Plus,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import { EmptyState, PageHeader, errorText } from './ui';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { BRIAND_AGENT_SKILL_MD } from '@briand/shared/briand-skill';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { isPlatformModule } from '@briand/shared/module-directory';
import type { Memory } from './api.js';
import { confirmPreparedConnectorDraft, confirmStagedConnectorMemory, gatewayApi } from './approval-service.js';
import { isConnectDeniedError } from '@enbox/auth';
import { watchChanges } from './change-stream';
import { browserBackground } from './background-client';
import { withApprovalReason } from './wallet-approval';

export interface ConnectorPanelProps {
  ownerDid?: string;
  connected: boolean;
  memories: Memory[];
  onConnect: () => void;
  onConfirmMemory: (memory: Memory) => void;
  onDismissMemory: (memory: Memory) => void;
  onMemorySaved?: () => void;
}

interface ServerStagedProposal {
  proposalId: string;
  status: 'pending' | 'confirmed' | 'dismissed';
  memory: Memory;
}

interface PreparedModuleDraft {
  draftId: string;
  entryId: string;
  actorSpiffeId: string;
  idempotencyKey: string;
  protocol: string;
  path: string;
  data: Record<string, unknown>;
  status: 'pending' | 'confirmed' | 'dismissed';
  createdAt: string;
}

interface ConnectorConnectionBundle {
  mcpUrl: string;
  baseMcpUrl: string;
  openApiUrl: string;
  claudeCodeCommand: string;
  codexCommand?: string;
  openCodeCommand?: string;
  claudeWebSettingsUrl?: string;
  chatGptWebSettingsUrl?: string;
  claudeDesktopBundleUrl?: string;
  cursorDeepLink?: string;
  vscodeDeepLink?: string;
}

interface ConnectorReplacementImpact {
  grantGeneration: number;
  pendingJobs: number;
  ownedApps: number;
  collectionCount: number;
  collections: string[];
}

interface QuickConnectPreset {
  clientId: string;
  displayName: string;
  tagline: string;
  badge: string;
  kind: 'claude' | 'chatgpt' | 'cursor' | 'gemini' | 'grok' | 'opencode';
  webSettingsUrl?: string;
}

const QUICK_CONNECT_PRESETS: readonly QuickConnectPreset[] = [
  {
    clientId: 'claude',
    displayName: 'Claude',
    tagline: 'Claude on the web, Claude Desktop and Claude Code.',
    badge: 'One-click setup',
    kind: 'claude',
    webSettingsUrl: 'https://claude.ai/settings/connectors',
  },
  {
    clientId: 'chatgpt',
    displayName: 'ChatGPT',
    tagline: 'ChatGPT apps, or a Custom GPT you can mention as @Briand.',
    badge: 'One-click setup',
    kind: 'chatgpt',
    webSettingsUrl: 'https://chatgpt.com/#settings/Connectors',
  },
  {
    clientId: 'gemini',
    displayName: 'Gemini',
    tagline: 'A custom app in Gemini on the web and on your phone.',
    badge: 'Paste a link',
    kind: 'gemini',
    webSettingsUrl: 'https://gemini.google.com/app',
  },
  {
    clientId: 'grok',
    displayName: 'Grok',
    tagline: 'A custom connector in Grok.',
    badge: 'Paste a link',
    kind: 'grok',
    webSettingsUrl: 'https://grok.com/connectors',
  },
  {
    clientId: 'cursor',
    displayName: 'Cursor & VS Code',
    tagline: 'Install in Cursor, VS Code or Windsurf with one click.',
    badge: 'One-click install',
    kind: 'cursor',
  },
  {
    clientId: 'opencode',
    displayName: 'OpenCode',
    tagline: 'One command in your terminal.',
    badge: 'One command',
    kind: 'opencode',
  },
];

interface ConnectorsApiResponse {
  connectors: ConnectorRegistrationEntry[];
  setup?: ConnectorConnectionBundle;
  connections?: Record<string, ConnectorConnectionBundle>;
  impacts?: Record<string, ConnectorReplacementImpact>;
  unreviewedProposals?: Memory[];
  serverProposals?: ServerStagedProposal[];
  preparedDrafts?: PreparedModuleDraft[];
}

interface WalletEnrollSymbol {
  id: number;
  emoji: string;
  label: string;
}

interface WalletEnrollChallenge {
  transactionId: string;
  walletUri: string;
  requestUri: string;
  expiresAt: string;
}

const CONNECTOR_CAPABILITY_OPTIONS: ReadonlyArray<{ scope: string; label: string }> = [
  { scope: 'memory:read', label: 'Read memories' },
  { scope: 'memory:propose', label: 'Suggest memories for review' },
  { scope: 'session:read', label: 'Search chat history' },
  { scope: 'conversation:sync', label: 'Sync chats to Briand' },
  { scope: 'module:read', label: 'Read approved collections' },
  { scope: 'module:prepare', label: 'Prepare saves for review' },
  { scope: 'apps:manage', label: 'Build private apps' },
  { scope: 'apps:publish', label: 'Publish apps to the web' },
  { scope: 'offline_access', label: 'Keep connected (refresh access)' },
];

const CONNECTOR_MEMORY_KIND_OPTIONS: ReadonlyArray<{
  scope: 'fact' | 'preference' | 'decision' | 'constraint' | 'session';
  label: string;
}> = [
  { scope: 'fact', label: 'Facts & profile' },
  { scope: 'preference', label: 'Preferences' },
  { scope: 'decision', label: 'Decisions' },
  { scope: 'constraint', label: 'Rules & boundaries' },
  { scope: 'session', label: 'Session history' },
];

function formatGrantedScopeLabel(scope: string): string {
  return CONNECTOR_CAPABILITY_OPTIONS.find(item => item.scope === scope)?.label ?? scope;
}

function formatScopeLabel(scope: string): string {
  switch (scope) {
    case 'decision':
      return 'Decisions';
    case 'constraint':
      return 'Rules & boundaries';
    case 'preference':
      return 'Preferences';
    case 'fact':
      return 'Facts & profile';
    case 'session':
      return 'Session summaries';
    case '*':
      return 'All memory types';
    default:
      return scope;
  }
}

const CONNECT_CANCELLED = '[@enbox/browser] Connect cancelled.';

const GRANTABLE_COLLECTIONS = PROTOCOL_CATALOG.filter(item => !isPlatformModule(item.definition.module)).sort((a, b) =>
  a.label.localeCompare(b.label),
);

function formatProtocolLabel(protocolUri: string): string {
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

import { BRIAND_SHORT_INSTRUCTIONS } from '@briand/shared/briand-skill';
export { BRIAND_SHORT_INSTRUCTIONS };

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
  const [grantModuleUri, setGrantModuleUri] = useState<string>('');
  const [grantAccess, setGrantAccess] = useState<'read' | 'write'>('read');
  const [grantBusyEntryId, setGrantBusyEntryId] = useState<string | null>(null);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [error, setError] = useState('');

  const [showEnrollForm, setShowEnrollForm] = useState(false);
  const [enrollClientId, setEnrollClientId] = useState('claude-code');
  const [enrollDisplayName, setEnrollDisplayName] = useState('Claude Code');
  const [enrollModules, setEnrollModules] = useState<string[]>([]);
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
  const [enrollChallenge, setEnrollChallenge] = useState<WalletEnrollChallenge | null>(null);
  const [enrollSymbols, setEnrollSymbols] = useState<WalletEnrollSymbol[] | null>(null);
  const [enrollReady, setEnrollReady] = useState(false);
  const [enrollBusy, setEnrollBusy] = useState(false);

  const [quickBusyClientId, setQuickBusyClientId] = useState<string | null>(null);
  const [publicSetup, setPublicSetup] = useState<ConnectorConnectionBundle | null>(null);
  const [impactsByClient, setImpactsByClient] = useState<Record<string, ConnectorReplacementImpact>>({});
  const [replaceConfirmed, setReplaceConfirmed] = useState(false);
  const [connectionBundlesByClient, setConnectionBundlesByClient] = useState<Record<string, ConnectorConnectionBundle>>(
    {},
  );
  const [activeConnection, setActiveConnection] = useState<{
    connector: ConnectorRegistrationEntry;
    connection: ConnectorConnectionBundle;
  } | null>(null);
  const [setupCopied, setSetupCopied] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const briandAgentSkill = BRIAND_AGENT_SKILL_MD;

  function downloadAgentSkill() {
    if (typeof document === 'undefined' || typeof URL === 'undefined') return;
    const blob = new Blob([briandAgentSkill], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'SKILL.md';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  async function copyValue(key: string, text: string): Promise<boolean> {
    let copied = false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      /* Fall back to synchronous textarea copy below when async user gesture expired */
    }
    if (!copied && typeof document !== 'undefined') {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', 'true');
        ta.style.position = 'fixed';
        ta.style.top = '-9999px';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        copied = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        /* Ignore in non-DOM test environments */
      }
    }
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(prev => (prev === key ? null : prev)), 2800);
    return copied;
  }

  async function handleQuickConnect(preset: QuickConnectPreset, options?: { openWebSettings?: boolean }) {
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
      setConnectors(prev => {
        const filtered = prev.filter(item => item.entryId !== res.connector.entryId);
        return [res.connector, ...filtered];
      });
      if (res.connection) {
        setConnectionBundlesByClient(prev => ({
          ...prev,
          [res.connector.clientId]: res.connection,
        }));
        setActiveConnection({ connector: res.connector, connection: res.connection });
        const copied = await copyValue(`quick-${preset.clientId}`, res.connection.mcpUrl);
        setSetupCopied(copied);
        if (options?.openWebSettings && preset.webSettingsUrl && typeof window !== 'undefined') {
          window.open(preset.webSettingsUrl, '_blank', 'noopener,noreferrer');
        }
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
      setConnectors(prev => prev.map(item => (item.entryId === entryId ? res.connector : item)));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setRevokingModuleKey(null);
    }
  }

  function openGrantPicker(
    conn: ConnectorRegistrationEntry,
    grantable: typeof GRANTABLE_COLLECTIONS,
    canRead: boolean,
    canWrite: boolean,
  ) {
    const first = grantable[0]?.definition.module ?? '';
    const existing = first ? conn.moduleAccess?.[first] : undefined;
    setGrantingEntryId(conn.entryId);
    setGrantModuleUri(first);
    setGrantAccess(existing === 'read' || (!canRead && canWrite) ? 'write' : 'read');
    setError('');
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
      setConnectors(prev => prev.map(item => (item.entryId === conn.entryId ? res.connector : item)));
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
      setConnectors(prev => prev.map(item => (item.entryId === entryId ? res.connector : item)));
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

  async function handleStartWalletEnroll(e: React.FormEvent) {
    e.preventDefault();
    setEnrollBusy(true);
    setError('');
    try {
      const started = await gatewayApi<WalletEnrollChallenge>('/connectors/enroll/start', {
        method: 'POST',
        body: JSON.stringify({
          clientId: enrollClientId.trim(),
          displayName: enrollDisplayName.trim() || enrollClientId.trim(),
          allowedProtocols: [ASSISTANT_PROTOCOL_URI, ...enrollModules],
          allowedMemoryScopes: enrollMemoryScopes,
          grantedScopes: enrollScopes,
        }),
      });
      setEnrollChallenge(started);
      setEnrollSymbols(null);
      setEnrollReady(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setEnrollBusy(false);
    }
  }

  const completeWalletEnroll = useCallback(async (transactionId: string) => {
    setEnrollBusy(true);
    setError('');
    try {
      const res = await gatewayApi<{
        connector: ConnectorRegistrationEntry;
        connection?: ConnectorConnectionBundle;
      }>('/connectors/enroll/verify', {
        method: 'POST',
        body: JSON.stringify({ transactionId }),
      });
      setConnectors(prev => {
        const filtered = prev.filter(item => item.entryId !== res.connector.entryId);
        return [res.connector, ...filtered];
      });
      if (res.connection) {
        setActiveConnection({ connector: res.connector, connection: res.connection });
      }
      setEnrollChallenge(null);
      setEnrollSymbols(null);
      setEnrollReady(false);
      setShowEnrollForm(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setEnrollBusy(false);
    }
  }, []);

  async function handleVerifyWalletEnroll(e: React.FormEvent) {
    e.preventDefault();
    if (!enrollChallenge) return;
    await completeWalletEnroll(enrollChallenge.transactionId);
  }

  useEffect(() => {
    if (!enrollChallenge) return;
    let active = true;
    let finishing = false;
    const poll = async () => {
      try {
        const status = await gatewayApi<{
          status: string;
          hasWalletResponse: boolean;
          verificationSymbols?: WalletEnrollSymbol[] | null;
        }>(`/connectors/enroll/${encodeURIComponent(enrollChallenge.transactionId)}/status`);
        if (!active) return;
        if (Array.isArray(status.verificationSymbols) && status.verificationSymbols.length === 3) {
          setEnrollSymbols(status.verificationSymbols);
        }
        if (status.hasWalletResponse && !finishing) {
          finishing = true;
          setEnrollReady(true);
          void completeWalletEnroll(enrollChallenge.transactionId);
        } else if (status.status === 'cancelled' || status.status === 'failed' || status.status === 'expired') {
          setError(
            status.status === 'expired'
              ? 'Wallet approval request expired. Start again.'
              : 'Wallet approval was cancelled. Start again.',
          );
          setEnrollChallenge(null);
          setEnrollSymbols(null);
          setEnrollReady(false);
        }
      } catch {
        // Ignore transient poll errors while waiting for wallet
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, 1200);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [enrollChallenge, completeWalletEnroll]);

  const memoryIds = new Set(memories.map(m => m.id));
  const combinedSuggestions = [
    ...memories.filter(m => m.status === 'unreviewed' && m.originClass === 'agent'),
    ...serverProposals.filter(sp => !memoryIds.has(sp.id)),
  ];

  const activeConnectors = connectors.filter(c => !c.revokedAt);
  const revokedConnectors = connectors.filter(c => !!c.revokedAt);

  function copyLabel(key: string, idle: string, done = 'Copied') {
    return copiedKey === key ? (
      <>
        <Check size={14} /> {done}
      </>
    ) : (
      <>
        <Copy size={14} /> {idle}
      </>
    );
  }

  function renderCopyField(label: string, value: string, key: string, buttonLabel: string, ariaLabel: string) {
    return (
      <label className="field">
        {label}
        <span className="code-field">
          <input readOnly aria-label={ariaLabel} value={value} onClick={e => e.currentTarget.select()} />
          <button type="button" className="button secondary small" onClick={() => void copyValue(key, value)}>
            {copyLabel(key, buttonLabel)}
          </button>
        </span>
      </label>
    );
  }

  function renderQuickConnectSection() {
    return (
      <section className="page-section" aria-labelledby="add-tool-heading">
        <div className="section-heading">
          <div>
            <h2 id="add-tool-heading">Add Briand to your AI tools</h2>
            <p>
              Connect with OAuth 2.1 using the public Briand MCP endpoint — no bearer tokens embedded in setup links or
              files.
            </p>
          </div>
        </div>
        {publicSetup && (
          <div className="card" style={{ marginBottom: '1rem' }} data-testid="public-oauth-setup-bar">
            {renderCopyField(
              'Briand MCP server URL (OAuth 2.1)',
              publicSetup.baseMcpUrl,
              'public-mcp-url',
              'Copy URL',
              'Public OAuth MCP Server URL',
            )}
            <details style={{ marginTop: '0.5rem' }}>
              <summary className="text-button">OpenAPI Actions, Claude Code &amp; Codex OAuth setup</summary>
              {renderCopyField(
                'Public OpenAPI 3.1 Action URL (OAuth 2.1 — credential-free)',
                publicSetup.openApiUrl,
                'public-openapi-url',
                'Copy',
                'Public OpenAPI Action URL',
              )}
              {renderCopyField(
                'Claude Code (OAuth 2.1)',
                publicSetup.claudeCodeCommand,
                'public-claude-code-cmd',
                'Copy',
                'Public Claude Code OAuth command',
              )}
              {renderCopyField(
                'Codex (OAuth 2.1)',
                publicSetup.codexCommand || `codex mcp add briand --url ${publicSetup.baseMcpUrl}`,
                'public-codex-cmd',
                'Copy',
                'Public Codex OAuth command',
              )}
              <p className="field-hint">
                Remote OAuth connections sync with your Enbox wallet; any local CLI SQLite drafts remain strictly
                private on your machine.
              </p>
            </details>
          </div>
        )}
        <div className="card-grid">
          {QUICK_CONNECT_PRESETS.map(preset => {
            const existing = activeConnectors.find(c => c.clientId === preset.clientId);
            const bundle = connectionBundlesByClient[preset.clientId] ?? publicSetup ?? undefined;
            const isBusy = quickBusyClientId === preset.clientId;
            const justCopied = copiedKey === `quick-${preset.clientId}`;
            const dxtUrl = bundle?.claudeDesktopBundleUrl;
            return (
              <div
                key={preset.clientId}
                className={`tool-card ${existing ? 'connected' : ''}`}
                data-testid={`quick-connect-${preset.clientId}`}
              >
                <div className="tool-card-header">
                  <strong>{preset.displayName}</strong>
                  <span className={`pill ${existing ? 'success' : 'muted'}`}>
                    {existing ? (
                      <>
                        <Check size={12} /> Connected
                      </>
                    ) : (
                      preset.badge
                    )}
                  </span>
                </div>
                <p>{preset.tagline}</p>
                <div className="card-actions">
                  {!existing ? (
                    <button
                      type="button"
                      className="button primary"
                      disabled={isBusy}
                      onClick={() => void handleQuickConnect(preset)}
                    >
                      {isBusy ? (
                        <>
                          <LoaderCircle size={14} className="spin" /> Connecting…
                        </>
                      ) : (
                        <>
                          <Sparkles size={14} /> Connect {preset.displayName}
                        </>
                      )}
                    </button>
                  ) : preset.kind === 'cursor' && bundle?.cursorDeepLink ? (
                    <>
                      <a href={bundle.cursorDeepLink} className="button primary">
                        <ExternalLink size={14} /> Install in Cursor
                      </a>
                      <button
                        type="button"
                        className="button secondary"
                        disabled={isBusy}
                        onClick={() => void handleOpenConnectionSetup(existing)}
                      >
                        {justCopied ? (
                          <>
                            <Check size={14} /> Copied
                          </>
                        ) : (
                          <>
                            <Copy size={14} /> Copy link
                          </>
                        )}
                      </button>
                    </>
                  ) : (
                    <>
                      {preset.webSettingsUrl && (
                        <button
                          type="button"
                          className="button primary"
                          disabled={isBusy}
                          onClick={() => void handleOpenConnectionSetup(existing, { openUrl: preset.webSettingsUrl })}
                        >
                          {justCopied ? (
                            <>
                              <Check size={14} /> Copied — opening…
                            </>
                          ) : (
                            <>
                              <ExternalLink size={14} /> Copy &amp; open {preset.displayName}
                            </>
                          )}
                        </button>
                      )}
                      <button
                        type="button"
                        className={preset.webSettingsUrl ? 'button secondary' : 'button primary'}
                        disabled={isBusy}
                        onClick={() => void handleOpenConnectionSetup(existing)}
                      >
                        {isBusy ? (
                          <>
                            <LoaderCircle size={14} className="spin" /> Preparing…
                          </>
                        ) : justCopied ? (
                          <>
                            <Check size={14} /> Copied
                          </>
                        ) : (
                          <>
                            <Copy size={14} /> Copy link
                          </>
                        )}
                      </button>
                    </>
                  )}
                </div>
                {existing &&
                  bundle &&
                  ((preset.kind === 'claude' && dxtUrl) ||
                    preset.kind === 'chatgpt' ||
                    (preset.kind === 'cursor' && bundle.vscodeDeepLink)) && (
                    <div className="tool-card-links">
                      {preset.kind === 'claude' && dxtUrl && (
                        <a href={dxtUrl} download="briand.mcpb" className="text-button">
                          <Download size={13} /> Claude Desktop extension
                        </a>
                      )}
                      {preset.kind === 'chatgpt' && (
                        <button
                          type="button"
                          className="text-button"
                          onClick={() => void copyValue('openapi-quick', bundle.openApiUrl)}
                        >
                          {copyLabel('openapi-quick', 'Copy Custom GPT action URL')}
                        </button>
                      )}
                      {preset.kind === 'cursor' && bundle.vscodeDeepLink && (
                        <a href={bundle.vscodeDeepLink} className="text-button">
                          <ExternalLink size={13} /> Install in VS Code
                        </a>
                      )}
                    </div>
                  )}
              </div>
            );
          })}
        </div>
        {renderConnectionSetupCard()}
      </section>
    );
  }

  function renderConnectionSetupCard() {
    if (!activeConnection) return null;
    const { connector, connection } = activeConnection;
    const isChatGpt = connector.clientId.toLowerCase().includes('chatgpt');
    const isClaude = connector.clientId.toLowerCase().includes('claude');
    const isCursor = connector.clientId.toLowerCase().includes('cursor');
    const client = connector.clientId.toLowerCase();
    const mcpEndpoint = connection.baseMcpUrl || connection.mcpUrl;
    const openCodeCommand = connection.openCodeCommand || `opencode mcp add briand --url ${mcpEndpoint}`;
    const codexCommand = connection.codexCommand || `codex mcp add briand --url ${mcpEndpoint}`;
    const webTargetUrl = isClaude
      ? connection.claudeWebSettingsUrl || 'https://claude.ai/settings/connectors'
      : isChatGpt
        ? connection.chatGptWebSettingsUrl || 'https://chatgpt.com/#settings/Connectors'
        : QUICK_CONNECT_PRESETS.find(preset => preset.clientId === client)?.webSettingsUrl;
    const dxtUrl = connection.claudeDesktopBundleUrl || `${mcpEndpoint.replace(/\/+$/, '')}/briand.mcpb`;
    const desktopJson = JSON.stringify({ mcpServers: { briand: { url: mcpEndpoint } } }, null, 2);
    const urlCopied = setupCopied || copiedKey === 'mcp-url' || copiedKey === `quick-${connector.clientId}`;

    return (
      <section
        className="setup-card"
        data-testid="connector-setup-card"
        aria-label={`Finish setting up ${connector.displayName}`}
      >
        <div className="setup-card-header">
          <strong>
            <Check size={16} />{' '}
            {urlCopied
              ? `${connector.displayName} is ready — Briand server URL copied`
              : `${connector.displayName} is ready — connect with OAuth below`}
          </strong>
          <button
            type="button"
            className="text-button"
            onClick={() => {
              setActiveConnection(null);
              setSetupCopied(false);
            }}
          >
            Done
          </button>
        </div>
        {isClaude ? (
          <ol>
            <li>
              In Claude, choose <strong>Add custom connector</strong> and name it <strong>Briand</strong>.
            </li>
            <li>
              Paste the Briand MCP URL below and select <strong>Add</strong>.
            </li>
            <li>Sign in with your Enbox Wallet when Claude opens Briand&apos;s OAuth prompt.</li>
          </ol>
        ) : isChatGpt ? (
          <ol>
            <li>
              In ChatGPT open <strong>Settings → Apps → Advanced settings</strong> and turn on{' '}
              <strong>Developer mode</strong>.
            </li>
            <li>
              Back in <strong>Apps</strong>, choose <strong>Create app</strong>, name it <strong>Briand</strong>, paste
              the Briand MCP URL, and choose <strong>OAuth</strong>.
            </li>
            <li>
              Complete wallet approval when prompted, then turn on <strong>Briand</strong> in a chat from the{' '}
              <strong>+</strong> menu.
            </li>
          </ol>
        ) : client === 'gemini' ? (
          <ol>
            <li>
              In Gemini on the web, open <strong>Settings &amp; help → Connected apps</strong>.
            </li>
            <li>
              Choose <strong>Add a custom app</strong>, paste the Briand MCP URL, and complete OAuth sign-in.
            </li>
          </ol>
        ) : client === 'grok' ? (
          <ol>
            <li>
              In Grok&apos;s connectors page, choose <strong>New connector → Custom</strong>.
            </li>
            <li>
              Name it <strong>Briand</strong>, paste the Briand MCP URL, and finish OAuth sign-in.
            </li>
          </ol>
        ) : client === 'opencode' ? (
          <ol>
            <li>
              Run this in your terminal: <code>{openCodeCommand}</code>
            </li>
            <li>Complete OAuth sign-in in your browser; OpenCode stores and refreshes its own token.</li>
          </ol>
        ) : isCursor ? (
          <ol>
            <li>
              Select <strong>Install in Cursor</strong> below (or copy the MCP URL), then approve OAuth sign-in when
              Cursor connects.
            </li>
          </ol>
        ) : (
          <ol>
            <li>
              Paste the Briand MCP URL below into {connector.displayName}&apos;s MCP settings and complete OAuth
              sign-in.
            </li>
          </ol>
        )}

        <label className="field">
          Briand MCP server URL (OAuth 2.1 — no embedded secrets)
          <span className="code-field">
            <input readOnly aria-label="Briand MCP URL" value={mcpEndpoint} onClick={e => e.currentTarget.select()} />
            <button
              type="button"
              className="button primary small"
              onClick={() => void copyValue('mcp-url', mcpEndpoint)}
            >
              {urlCopied ? (
                <>
                  <Check size={14} /> Copied
                </>
              ) : (
                <>
                  <Copy size={14} /> Copy URL
                </>
              )}
            </button>
          </span>
        </label>
        {client === 'opencode' && (
          <label className="field">
            OpenCode command
            <span className="code-field">
              <input
                readOnly
                aria-label="OpenCode command"
                value={openCodeCommand}
                onClick={e => e.currentTarget.select()}
              />
              <button
                type="button"
                className="button primary small"
                onClick={() => void copyValue('opencode-command', openCodeCommand)}
              >
                {copyLabel('opencode-command', 'Copy command')}
              </button>
            </span>
          </label>
        )}
        <div className="card-actions">
          {webTargetUrl && (
            <a
              href={webTargetUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="button secondary"
              onClick={() => void copyValue('mcp-url', mcpEndpoint)}
            >
              <ExternalLink size={14} /> Open {connector.displayName}
            </a>
          )}
          {isClaude && (
            <a href={dxtUrl} download="briand.mcpb" className="button secondary">
              <Download size={14} /> Claude Desktop extension (.mcpb)
            </a>
          )}
          {isCursor && connection.cursorDeepLink && (
            <a href={connection.cursorDeepLink} className="button secondary">
              <ExternalLink size={14} /> Install in Cursor
            </a>
          )}
          {isCursor && connection.vscodeDeepLink && (
            <a href={connection.vscodeDeepLink} className="button secondary">
              <ExternalLink size={14} /> Install in VS Code
            </a>
          )}
        </div>
        {isChatGpt && (
          <details>
            <summary>Use a Custom GPT instead</summary>
            <p className="field-hint">
              Create a GPT, open Configure → Actions → Import from URL, paste this public OpenAPI URL, and choose OAuth
              2.1 authentication.
            </p>
            {renderCopyField(
              'Custom GPT OpenAPI URL',
              connection.openApiUrl,
              'openapi-url',
              'Copy',
              'OpenAPI Action URL',
            )}
          </details>
        )}
        <details>
          <summary>CLI &amp; editor setup (OAuth 2.1)</summary>
          {renderCopyField(
            'Claude Code command',
            connection.claudeCodeCommand,
            'cli-cmd',
            'Copy',
            'Claude Code CLI command',
          )}
          {renderCopyField('Codex command', codexCommand, 'codex-cmd', 'Copy', 'Codex CLI command')}
          {renderCopyField('OpenCode command', openCodeCommand, 'opencode-dev-cmd', 'Copy', 'OpenCode CLI command')}
          <div className="card-actions">
            <button type="button" className="text-button" onClick={() => void copyValue('desktop-json', desktopJson)}>
              {copyLabel('desktop-json', 'Copy JSON config for Cursor or Claude Desktop')}
            </button>
          </div>
        </details>
        <p className="field-hint">
          This URL contains no personal tokens. Each tool signs in with OAuth 2.1 PKCE and refreshes automatically;
          revoking below cuts off access immediately.
        </p>
      </section>
    );
  }

  function renderEnrollSection() {
    if (!showEnrollForm) {
      return (
        <button type="button" className="button secondary" onClick={() => setShowEnrollForm(true)}>
          <Wallet size={14} /> Approve new tool with Enbox Wallet
        </button>
      );
    }
    if (!enrollChallenge) {
      const normalizedClientId = enrollClientId.trim();
      const existingSameClient = activeConnectors.find(c => c.clientId === normalizedClientId);
      const impact = existingSameClient ? impactsByClient[existingSameClient.clientId] : undefined;
      return (
        <form onSubmit={e => void handleStartWalletEnroll(e)} className="form-stack">
          <h3>Approve a tool with your wallet</h3>
          <div className="form-row">
            <label className="field">
              Tool ID
              <input
                aria-label="Tool client ID"
                placeholder="claude-code"
                value={enrollClientId}
                onChange={e => {
                  setEnrollClientId(e.target.value);
                  setReplaceConfirmed(false);
                }}
                maxLength={64}
              />
            </label>
            <label className="field">
              Display name
              <input
                aria-label="Tool display name"
                placeholder="Claude Code"
                value={enrollDisplayName}
                onChange={e => setEnrollDisplayName(e.target.value)}
                maxLength={120}
              />
            </label>
          </div>
          {existingSameClient && (
            <div className="inline-warning" role="alert" data-testid="connector-replacement-impact">
              <strong>
                Replacing active connection “{existingSameClient.displayName}” (generation v
                {existingSameClient.grantGeneration} → v{existingSameClient.grantGeneration + 1})
              </strong>
              <p className="field-hint">
                Normal OAuth token refresh keeps the same generation without disrupting running work. Re-enrolling the
                same Tool ID changes its generation:{' '}
                {impact
                  ? `${impact.pendingJobs} pending job(s), ${impact.ownedApps} tool-owned app(s), and ${impact.collectionCount} approved collection(s)`
                  : 'existing pending jobs and collection approvals'}{' '}
                will belong to the previous generation. You keep full access to all prior apps in Briand, and the
                replacement cannot claim earlier generation work.
              </p>
              <div className="card-actions">
                <label className="checkbox-field">
                  <input
                    type="checkbox"
                    checked={replaceConfirmed}
                    onChange={e => setReplaceConfirmed(e.target.checked)}
                  />
                  <span>I understand and want to replace {existingSameClient.displayName}</span>
                </label>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    setEnrollClientId(`${normalizedClientId}-2`.slice(0, 64));
                    setEnrollDisplayName(`${enrollDisplayName.trim() || normalizedClientId} (2)`.slice(0, 120));
                    setReplaceConfirmed(false);
                  }}
                >
                  Use a separate parallel Tool ID instead
                </button>
              </div>
            </div>
          )}
          <details>
            <summary className="text-button">Permissions &amp; memory kinds</summary>
            <div className="module-checklist" data-testid="enroll-scope-checklist">
              {CONNECTOR_CAPABILITY_OPTIONS.map(opt => {
                const checked = enrollScopes.includes(opt.scope);
                return (
                  <label key={opt.scope} className="checkbox-field">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setEnrollScopes(prev => {
                          if (checked) {
                            const next = prev.filter(
                              s => s !== opt.scope && !(opt.scope === 'apps:manage' && s === 'apps:publish'),
                            );
                            return next.some(s => s !== 'offline_access') ? next : prev;
                          }
                          const next = [...prev, opt.scope];
                          if (opt.scope === 'apps:publish' && !next.includes('apps:manage')) next.push('apps:manage');
                          return next;
                        })
                      }
                    />
                    <span>{opt.label}</span>
                  </label>
                );
              })}
            </div>
            <div className="module-checklist" data-testid="enroll-memory-kind-checklist">
              {CONNECTOR_MEMORY_KIND_OPTIONS.map(opt => {
                const checked = enrollMemoryScopes.includes(opt.scope);
                return (
                  <label key={opt.scope} className="checkbox-field">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setEnrollMemoryScopes(prev => {
                          if (checked) {
                            const next = prev.filter(s => s !== opt.scope);
                            return next.length > 0 ? next : prev;
                          }
                          return [...prev, opt.scope];
                        })
                      }
                    />
                    <span>{opt.label}</span>
                  </label>
                );
              })}
            </div>
          </details>
          <details>
            <summary className="text-button">Also allow these data modules</summary>
            <div className="module-checklist">
              {PROTOCOL_CATALOG.filter(pack => !isPlatformModule(pack.definition.module)).map(pack => {
                const checked = enrollModules.includes(pack.definition.module);
                return (
                  <label key={pack.definition.module} className="checkbox-field">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setEnrollModules(prev =>
                          checked ? prev.filter(u => u !== pack.definition.module) : [...prev, pack.definition.module],
                        )
                      }
                    />
                    <span>{pack.label}</span>
                  </label>
                );
              })}
            </div>
          </details>
          <div className="card-actions">
            <button
              type="submit"
              className="button primary"
              disabled={enrollBusy || (Boolean(existingSameClient) && !replaceConfirmed)}
            >
              {enrollBusy ? <LoaderCircle size={14} className="spin" /> : <Wallet size={14} />} Start wallet approval
            </button>
            <button type="button" className="text-button" onClick={() => setShowEnrollForm(false)}>
              Cancel
            </button>
          </div>
        </form>
      );
    }
    return (
      <form onSubmit={e => void handleVerifyWalletEnroll(e)} className="form-stack">
        <h3>Approve in your Enbox Wallet</h3>
        <p>
          {enrollSymbols
            ? 'Match these 3 verification symbols in your Enbox Wallet, then approve. Briand will finish connecting automatically.'
            : 'Open your Enbox Wallet to start approval. Three verification symbols will appear here once your wallet loads the request.'}
        </p>
        <a href={enrollChallenge.walletUri} target="_blank" rel="noopener noreferrer" className="button secondary">
          <ExternalLink size={14} /> Open Enbox Wallet
        </a>
        {enrollSymbols && (
          <ul
            className="verify-symbols"
            aria-label="Verification symbols"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(3, minmax(84px, 1fr))',
              gap: '0.6rem',
              listStyle: 'none',
              padding: 0,
              margin: '0.25rem 0',
            }}
          >
            {enrollSymbols.map(symbol => (
              <li
                key={symbol.id}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: '0.2rem',
                  padding: '0.65rem 0.5rem',
                  borderRadius: '10px',
                  border: '1px solid var(--line-strong, #dcd2c0)',
                  background: 'var(--surface-2, #f6f1e7)',
                }}
              >
                <span aria-hidden="true" style={{ fontSize: '1.6rem', lineHeight: 1.1 }}>
                  {symbol.emoji}
                </span>
                <span style={{ fontSize: '0.82rem', fontWeight: 650 }}>{symbol.label}</span>
              </li>
            ))}
          </ul>
        )}
        <div className="card-actions">
          <button type="submit" className="button primary" disabled={enrollBusy || !enrollReady}>
            {enrollBusy ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />} Complete connection
          </button>
          <button
            type="button"
            className="text-button"
            onClick={() => {
              setEnrollChallenge(null);
              setEnrollSymbols(null);
              setEnrollReady(false);
            }}
          >
            Cancel
          </button>
        </div>
      </form>
    );
  }

  function renderReviewSection() {
    if (!combinedSuggestions.length && !preparedDrafts.length) return null;
    return (
      <section className="page-section" aria-labelledby="tool-review-heading">
        <div className="section-heading">
          <div>
            <h2 id="tool-review-heading">
              Suggestions awaiting review ({combinedSuggestions.length + preparedDrafts.length})
            </h2>
            <p>Nothing a tool suggests is saved until you confirm it.</p>
          </div>
        </div>
        <div className="memory-list">
          {combinedSuggestions.map(suggestion => {
            const toolName = suggestion.provenance?.displayName || suggestion.provenance?.clientId || 'Connected tool';
            const verifiedDomain = verifiedDomainLabel(suggestion.provenance?.verifiedOrigin);
            const isBrowserSynced = memoryIds.has(suggestion.id);
            const isItemBusy = busyItemId === suggestion.id;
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
                    {isBrowserSynced ? (
                      <>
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
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="memory-confirm-btn"
                          disabled={isItemBusy}
                          onClick={() => void handleConfirmServerProposal(suggestion)}
                        >
                          {isItemBusy ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />} Confirm
                        </button>
                        <button
                          type="button"
                          disabled={isItemBusy}
                          onClick={() => void handleDismissServerProposal(suggestion)}
                        >
                          <Trash2 size={14} /> Dismiss
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
          {preparedDrafts.map(draft => {
            const isDraftBusy = busyItemId === draft.draftId;
            return (
              <article
                key={draft.draftId}
                className="memory-card needs-review"
                data-testid={`draft-card-${draft.draftId}`}
              >
                <div className="suggestion-source">
                  <FileCode2 size={13} />
                  <span>
                    {formatProtocolLabel(draft.protocol)} · {draft.path}
                  </span>
                </div>
                <dl className="kv">
                  {Object.entries(draft.data)
                    .slice(0, 8)
                    .map(([field, value]) => (
                      <Fragment key={field}>
                        <dt>{field}</dt>
                        <dd>{typeof value === 'object' ? JSON.stringify(value) : String(value ?? '')}</dd>
                      </Fragment>
                    ))}
                </dl>
                <div className="memory-footer">
                  <div className="memory-actions">
                    <button
                      type="button"
                      className="memory-confirm-btn"
                      disabled={isDraftBusy}
                      onClick={() => void handleSavePreparedDraft(draft)}
                    >
                      {isDraftBusy ? <LoaderCircle size={14} className="spin" /> : <Check size={14} />} Save draft
                    </button>
                    <button type="button" disabled={isDraftBusy} onClick={() => void handleDismissPreparedDraft(draft)}>
                      <Trash2 size={14} /> Dismiss draft
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      </section>
    );
  }

  function renderConnection(conn: ConnectorRegistrationEntry, revoked = false) {
    const domain = verifiedDomainLabel(conn.verifiedOrigin);
    const isRevoking = revokingId === conn.entryId;
    return (
      <article
        key={conn.entryId}
        className={`card connection-row ${revoked ? 'revoked' : ''}`}
        data-testid={`connector-card-${conn.clientId}`}
      >
        <div>
          <h3>
            {conn.displayName}
            {revoked ? (
              <span className="pill muted">
                <ShieldOff size={12} /> Access revoked
              </span>
            ) : domain ? (
              <span className="trust-badge verified">
                <ShieldCheck size={12} /> Verified domain: {domain}
              </span>
            ) : (
              <span className="trust-badge unverified">
                <ShieldAlert size={12} /> Unverified tool name (self-registered)
              </span>
            )}
          </h3>
          {!revoked &&
            (() => {
              const accessEntries = Object.entries(conn.moduleAccess ?? {});
              const extraProtocols = conn.allowedProtocols.filter(uri => !conn.moduleAccess?.[uri]);
              const canReadCollections = !conn.grantedScopes || conn.grantedScopes.includes('module:read');
              const canWriteCollections = !conn.grantedScopes || conn.grantedScopes.includes('module:prepare');
              const grantable = GRANTABLE_COLLECTIONS.filter(item => {
                const cur = conn.moduleAccess?.[item.definition.module];
                return canWriteCollections ? cur !== 'write' : !cur;
              });
              const isGrantingHere = grantingEntryId === conn.entryId;
              const isGrantBusy = grantBusyEntryId === conn.entryId;
              const selectedUri = grantable.some(item => item.definition.module === grantModuleUri)
                ? grantModuleUri
                : (grantable[0]?.definition.module ?? '');
              const selectedExisting = selectedUri ? conn.moduleAccess?.[selectedUri] : undefined;
              const effectiveAccess: 'read' | 'write' =
                selectedExisting === 'read' || (!canReadCollections && canWriteCollections)
                  ? 'write'
                  : !canWriteCollections
                    ? 'read'
                    : grantAccess;
              return (
                <div className="connection-scope">
                  <div>
                    <strong>Memory kinds:</strong> {conn.allowedMemoryScopes.map(formatScopeLabel).join(', ')}
                  </div>
                  {conn.grantedScopes && conn.grantedScopes.length > 0 && (
                    <div>
                      <strong>Permissions:</strong> {conn.grantedScopes.map(formatGrantedScopeLabel).join(', ')}
                    </div>
                  )}
                  <div className="connection-modules">
                    <strong>Collection access:</strong>{' '}
                    {accessEntries.length > 0 ? (
                      accessEntries.map(([uri, access]) => {
                        const busyKey = `${conn.entryId}:${uri}`;
                        const isBusy = revokingModuleKey === busyKey;
                        const label =
                          PROTOCOL_CATALOG.find(item => item.definition.module === uri)?.label ??
                          formatProtocolLabel(uri);
                        return (
                          <span key={uri} className="pill" data-testid={`connector-module-${conn.clientId}-${uri}`}>
                            {label} ({access === 'write' ? 'Read & save' : 'Read'})
                            <button
                              type="button"
                              className="pill-remove"
                              aria-label={`Revoke ${label} access for ${conn.displayName}`}
                              disabled={isBusy}
                              onClick={() => void handleRevokeModule(conn.entryId, uri)}
                            >
                              {isBusy ? <LoaderCircle size={11} className="spin" /> : <X size={11} />}
                            </button>
                          </span>
                        );
                      })
                    ) : (
                      <span className="connection-grant-empty">None yet</span>
                    )}
                    {(canReadCollections || canWriteCollections) && grantable.length > 0 && !isGrantingHere && (
                      <button
                        type="button"
                        className="button secondary small"
                        data-testid={`connector-grant-open-${conn.clientId}`}
                        onClick={() => openGrantPicker(conn, grantable, canReadCollections, canWriteCollections)}
                      >
                        <Plus size={13} /> Allow collection
                      </button>
                    )}
                  </div>
                  {(canReadCollections || canWriteCollections) && grantable.length > 0 && isGrantingHere && (
                    <form
                      className="connection-grant-form"
                      data-testid={`connector-grant-form-${conn.clientId}`}
                      onSubmit={event => {
                        event.preventDefault();
                        void handleGrantModule(conn, selectedUri, effectiveAccess);
                      }}
                    >
                      <select
                        aria-label="Collection"
                        value={selectedUri}
                        disabled={isGrantBusy}
                        onChange={event => {
                          const nextUri = event.target.value;
                          setGrantModuleUri(nextUri);
                          if (conn.moduleAccess?.[nextUri] === 'read') setGrantAccess('write');
                          else if (!canReadCollections && canWriteCollections) setGrantAccess('write');
                          else if (!canWriteCollections) setGrantAccess('read');
                        }}
                      >
                        {grantable.map(item => {
                          const uri = item.definition.module;
                          const suffix = conn.moduleAccess?.[uri] === 'read' ? ' (upgrade to Read & save)' : '';
                          return (
                            <option key={uri} value={uri}>
                              {item.label}
                              {suffix}
                            </option>
                          );
                        })}
                      </select>
                      {canReadCollections && canWriteCollections && selectedExisting !== 'read' && (
                        <select
                          aria-label="Access level"
                          value={effectiveAccess}
                          disabled={isGrantBusy}
                          onChange={event => setGrantAccess(event.target.value === 'write' ? 'write' : 'read')}
                        >
                          <option value="read">Read</option>
                          <option value="write">Read & save</option>
                        </select>
                      )}
                      <button type="submit" className="button primary small" disabled={isGrantBusy || !selectedUri}>
                        {isGrantBusy ? (
                          <>
                            <LoaderCircle size={13} className="spin" /> Allowing…
                          </>
                        ) : (
                          'Allow'
                        )}
                      </button>
                      <button
                        type="button"
                        className="button secondary small"
                        disabled={isGrantBusy}
                        onClick={() => setGrantingEntryId(null)}
                      >
                        Cancel
                      </button>
                    </form>
                  )}
                  {!canReadCollections && !canWriteCollections && (
                    <p className="connection-grant-hint" data-testid={`connector-grant-scope-hint-${conn.clientId}`}>
                      Reconnect {conn.displayName} with “Read approved collections” enabled to grant collection access.
                    </p>
                  )}
                  {extraProtocols.length > 0 && (
                    <div>
                      <strong>Data it can use:</strong> {extraProtocols.map(formatProtocolLabel).join(', ')}
                    </div>
                  )}
                </div>
              );
            })()}
        </div>
        {!revoked && (
          <div className="card-actions">
            <button
              type="button"
              className="button secondary small"
              disabled={quickBusyClientId === conn.clientId}
              onClick={() => void handleOpenConnectionSetup(conn)}
            >
              {copiedKey === `quick-${conn.clientId}` ? (
                <>
                  <Check size={14} /> Copied
                </>
              ) : (
                <>
                  <Copy size={14} /> Setup link
                </>
              )}
            </button>
            <button
              type="button"
              className="button secondary small"
              disabled={isRevoking}
              onClick={() => void handleRevoke(conn.entryId)}
            >
              {isRevoking ? (
                <>
                  <LoaderCircle size={14} className="spin" /> Revoking…
                </>
              ) : (
                <>
                  <ShieldOff size={14} /> Revoke access
                </>
              )}
            </button>
          </div>
        )}
      </article>
    );
  }

  function renderConnections() {
    if (!connectors.length) return null;
    return (
      <section className="page-section" aria-labelledby="connected-heading">
        <div className="section-heading">
          <div>
            <h2 id="connected-heading">Connected ({activeConnectors.length})</h2>
            <p>What each tool can see. Revoking turns its link off immediately.</p>
          </div>
        </div>
        {activeConnectors.length > 0 ? (
          activeConnectors.map(conn => renderConnection(conn))
        ) : (
          <p className="field-hint">No tools are connected right now.</p>
        )}
        {revokedConnectors.length > 0 && (
          <details className="collapsible">
            <summary>
              Disconnected tools ({revokedConnectors.length})<ChevronDown size={16} className="chevron" />
            </summary>
            <div className="collapsible-body">{revokedConnectors.map(conn => renderConnection(conn, true))}</div>
          </details>
        )}
      </section>
    );
  }

  function renderMoreSection() {
    return (
      <section className="page-section" aria-labelledby="more-heading">
        <div className="section-heading">
          <h2 id="more-heading">More options</h2>
        </div>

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
              <code>protocol_list</code> → <code>record_prepare</code>), and approval-link follow-up across every new
              chat, drop this <code>SKILL.md</code> into your agent's skills directory (for example
              <code>~/.claude/skills/briand/SKILL.md</code> or <code>.cursor/skills/briand/SKILL.md</code>) or paste it
              into Claude or ChatGPT custom instructions.
            </p>
            <pre className="code-block">{briandAgentSkill}</pre>
            <div className="card-actions">
              <button
                type="button"
                className="button secondary"
                onClick={() => void copyValue('short-instructions', BRIAND_SHORT_INSTRUCTIONS)}
              >
                <Copy size={15} /> {copyLabel('short-instructions', 'Copy short instructions')}
              </button>
              <button
                type="button"
                className="button secondary"
                onClick={() => void copyValue('default-prompt-snippet', briandAgentSkill)}
              >
                <Copy size={15} /> {copyLabel('default-prompt-snippet', 'Copy SKILL.md')}
              </button>
              <button type="button" className="button secondary" onClick={downloadAgentSkill}>
                <Download size={15} /> Download SKILL.md
              </button>
            </div>
          </div>
        </details>

        <div className="card">
          <p className="field-hint">
            Using another MCP-compatible tool? Approve it with your wallet to give it a scoped connection.
          </p>
          <div className="card-actions">{renderEnrollSection()}</div>
        </div>
      </section>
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
          {renderReviewSection()}
          {renderQuickConnectSection()}
          {renderConnections()}
          {renderMoreSection()}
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
