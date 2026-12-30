import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { isPlatformModule } from '@briand/shared/module-directory';
import { buildPublicOAuthSetupBundle } from '@briand/shared/oauth-mcp';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { getConfidentialMcpUrl } from '../confidential/config';
import { copyTextToClipboard, formatHost, formatProtocolLabel } from '../format';
import { downloadBlob } from '../shared/browser-utils';

export { copyTextToClipboard, formatProtocolLabel };

export interface ConnectorConnectionBundle {
  mcpUrl: string;
  claudeCodeCommand: string;
  codexCommand?: string;
  openCodeCommand?: string;
  claudeWebSettingsUrl?: string;
  chatGptWebSettingsUrl?: string;
  cursorDeepLink?: string;
  vscodeDeepLink?: string;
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
    tagline: 'Use Briand as an app in ChatGPT.',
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
    tagline: 'Use Briand in your Grok chats.',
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

export type ConnectorIconKind = QuickConnectPreset['kind'] | 'vscode';

export const VERIFIED_ORIGIN_TO_KIND: ReadonlyMap<string, ConnectorIconKind> = new Map([
  ['https://claude.ai', 'claude'],
  ['https://chatgpt.com', 'chatgpt'],
  ['https://gemini.google.com', 'gemini'],
  ['https://grok.com', 'grok'],
  ['https://cursor.com', 'cursor'],
  ['https://opencode.ai', 'opencode'],
  ['https://vscode.dev', 'vscode'],
]);

/** Matches a preset or CIMD/legacy connector to its known preset kind via verifiedOrigin (falling back to clientId). */
export function presetKindForConnector(
  connector: Pick<ConnectorRegistrationEntry, 'clientId' | 'verifiedOrigin'> | QuickConnectPreset,
): QuickConnectPreset['kind'] | undefined {
  if ('kind' in connector) return connector.kind;
  const fromOrigin = connector.verifiedOrigin ? VERIFIED_ORIGIN_TO_KIND.get(connector.verifiedOrigin) : undefined;
  if (fromOrigin) return fromOrigin === 'vscode' ? 'cursor' : fromOrigin;
  return QUICK_CONNECT_PRESETS.find(preset => preset.clientId === connector.clientId)?.kind;
}

export const CONNECTOR_CAPABILITY_OPTIONS: ReadonlyArray<{ scope: string; label: string }> = [
  { scope: 'memory:read', label: 'Read memories' },
  { scope: 'memory:propose', label: 'Suggest memories for review' },
  { scope: 'session:read', label: 'Search chat history' },
  { scope: 'conversation:sync', label: 'Sync chats to Briand' },
  { scope: 'module:read', label: 'Read approved collections' },
  { scope: 'module:prepare', label: 'Prepare saves for review' },
  { scope: 'apps:manage', label: 'Build private apps' },
  { scope: 'offline_access', label: 'Keep connected (refresh access)' },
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
  downloadBlob(new Blob([content], { type: 'text/markdown;charset=utf-8' }), filename);
}

/** Rewrites all CLI commands and editor deep links consistently to the confidential MCP endpoint URL. */
export function buildConfidentialSetupBundle(
  base?: Partial<ConnectorConnectionBundle>,
  mcpUrl = getConfidentialMcpUrl(),
): ConnectorConnectionBundle {
  const originBase = mcpUrl.replace(/\/mcp\/?$/, '').replace(/\/+$/, '');
  const generated = buildPublicOAuthSetupBundle(originBase);
  return {
    ...(base ?? {}),
    ...generated,
    mcpUrl,
    claudeWebSettingsUrl: base?.claudeWebSettingsUrl || generated.claudeWebSettingsUrl,
    chatGptWebSettingsUrl: base?.chatGptWebSettingsUrl || generated.chatGptWebSettingsUrl,
  };
}
