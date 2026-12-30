import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { isPlatformModule } from '@briand/shared/module-directory';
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

function encodeBase64Utf8(value: string): string {
  if (typeof btoa === 'function') {
    const bytes = new TextEncoder().encode(value);
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary);
  }
  return Buffer.from(value, 'utf8').toString('base64');
}

export function buildConfidentialSetupBundle(
  mcpUrl = getConfidentialMcpUrl(),
  existing?: Partial<ConnectorConnectionBundle>,
): ConnectorConnectionBundle {
  const cursorConfigBase64 = encodeBase64Utf8(JSON.stringify({ url: mcpUrl }));
  const vscodePayload = encodeURIComponent(JSON.stringify({ name: 'briand', type: 'http', url: mcpUrl }));
  return {
    mcpUrl,
    claudeCodeCommand: `claude mcp add --transport http briand ${mcpUrl}`,
    codexCommand: `codex mcp add briand --url ${mcpUrl}`,
    openCodeCommand: `opencode mcp add briand --url ${mcpUrl}`,
    claudeWebSettingsUrl: existing?.claudeWebSettingsUrl || 'https://claude.ai/settings/connectors',
    chatGptWebSettingsUrl: existing?.chatGptWebSettingsUrl || 'https://chatgpt.com/#settings/Connectors',
    cursorDeepLink: `cursor://anysphere.cursor-deeplink/mcp/install?name=Briand&config=${cursorConfigBase64}`,
    vscodeDeepLink: `vscode:mcp/install?${vscodePayload}`,
  };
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
