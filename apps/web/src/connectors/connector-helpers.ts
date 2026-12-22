import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { isPlatformModule } from '@briand/shared/module-directory';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import type { Memory } from '../api.js';
import { copyTextToClipboard, formatHost, formatProtocolLabel } from '../format';
import type { PreparedConnectorModuleDraft, ServerStagedConnectorProposal } from '../inbox-service.js';

export type PreparedModuleDraft = PreparedConnectorModuleDraft;
export { copyTextToClipboard, formatProtocolLabel };

export interface ConnectorConnectionBundle {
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

export interface ConnectorReplacementImpact {
  grantGeneration: number;
  pendingJobs: number;
  ownedApps: number;
  collectionCount: number;
  collections: string[];
}

export interface QuickConnectPreset {
  clientId: string;
  displayName: string;
  tagline: string;
  badge: string;
  kind: 'claude' | 'chatgpt' | 'cursor' | 'gemini' | 'grok' | 'opencode';
  webSettingsUrl?: string;
}

export interface ConnectorsApiResponse {
  connectors: ConnectorRegistrationEntry[];
  setup?: ConnectorConnectionBundle;
  connections?: Record<string, ConnectorConnectionBundle>;
  impacts?: Record<string, ConnectorReplacementImpact>;
  unreviewedProposals?: Memory[];
  serverProposals?: ServerStagedConnectorProposal[];
  preparedDrafts?: PreparedModuleDraft[];
}

export interface WalletEnrollSymbol {
  id: number;
  emoji: string;
  label: string;
}

export interface WalletEnrollChallenge {
  transactionId: string;
  walletUri: string;
  requestUri: string;
  expiresAt: string;
}

export const QUICK_CONNECT_PRESETS: readonly QuickConnectPreset[] = [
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

export const CONNECTOR_CAPABILITY_OPTIONS: ReadonlyArray<{ scope: string; label: string }> = [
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

export const CONNECTOR_MEMORY_KIND_OPTIONS: ReadonlyArray<{
  scope: 'fact' | 'preference' | 'decision' | 'constraint' | 'session';
  label: string;
}> = [
  { scope: 'fact', label: 'Facts & profile' },
  { scope: 'preference', label: 'Preferences' },
  { scope: 'decision', label: 'Decisions' },
  { scope: 'constraint', label: 'Rules & boundaries' },
  { scope: 'session', label: 'Session history' },
];

export const GRANTABLE_COLLECTIONS = PROTOCOL_CATALOG.filter(item => !isPlatformModule(item.definition.module)).sort(
  (a, b) => a.label.localeCompare(b.label),
);

export function formatGrantedScopeLabel(scope: string): string {
  return CONNECTOR_CAPABILITY_OPTIONS.find(item => item.scope === scope)?.label ?? scope;
}

export function formatScopeLabel(scope: string): string {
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

export function verifiedDomainLabel(verifiedOrigin?: string): string | null {
  return verifiedOrigin ? formatHost(verifiedOrigin) : null;
}

export function downloadMarkdownFile(filename: string, content: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
