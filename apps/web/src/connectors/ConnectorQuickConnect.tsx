import type { ReactNode } from 'react';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { Check, Copy, Download, ExternalLink, LoaderCircle, Sparkles } from 'lucide-react';
import { type ConnectorConnectionBundle, QUICK_CONNECT_PRESETS, type QuickConnectPreset } from './connector-helpers';
import { CopyField, CopyLabel } from './ConnectorSetupCard';

interface QuickConnectPresetCardProps {
  preset: QuickConnectPreset;
  existing?: ConnectorRegistrationEntry;
  bundle?: ConnectorConnectionBundle;
  isBusy: boolean;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
  onQuickConnect: (preset: QuickConnectPreset) => void;
  onOpenConnectionSetup: (conn: ConnectorRegistrationEntry, options?: { openUrl?: string }) => void;
}

function QuickConnectPresetCard({
  preset,
  existing,
  bundle,
  isBusy,
  copiedKey,
  onCopy,
  onQuickConnect,
  onOpenConnectionSetup,
}: QuickConnectPresetCardProps) {
  const justCopied = copiedKey === `quick-${preset.clientId}`;
  const dxtUrl = bundle?.claudeDesktopBundleUrl;
  const hasExtraLinks =
    Boolean(existing && bundle) &&
    ((preset.kind === 'claude' && Boolean(dxtUrl)) ||
      preset.kind === 'chatgpt' ||
      (preset.kind === 'cursor' && Boolean(bundle?.vscodeDeepLink)));

  return (
    <div className={`tool-card ${existing ? 'connected' : ''}`} data-testid={`quick-connect-${preset.clientId}`}>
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
          <button type="button" className="button primary" disabled={isBusy} onClick={() => onQuickConnect(preset)}>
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
              onClick={() => onOpenConnectionSetup(existing)}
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
                onClick={() => onOpenConnectionSetup(existing, { openUrl: preset.webSettingsUrl })}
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
              onClick={() => onOpenConnectionSetup(existing)}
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
      {hasExtraLinks && bundle && (
        <div className="tool-card-links">
          {preset.kind === 'claude' && dxtUrl && (
            <a href={dxtUrl} download="briand.mcpb" className="text-button">
              <Download size={13} /> Claude Desktop extension
            </a>
          )}
          {preset.kind === 'chatgpt' && (
            <button type="button" className="text-button" onClick={() => onCopy('openapi-quick', bundle.openApiUrl)}>
              <CopyLabel copiedKey={copiedKey} copyKey="openapi-quick" idle="Copy Custom GPT action URL" />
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
}

interface ConnectorQuickConnectProps {
  publicSetup: ConnectorConnectionBundle | null;
  activeConnectors: ConnectorRegistrationEntry[];
  connectionBundlesByClient: Record<string, ConnectorConnectionBundle>;
  quickBusyClientId: string | null;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
  onQuickConnect: (preset: QuickConnectPreset) => void;
  onOpenConnectionSetup: (conn: ConnectorRegistrationEntry, options?: { openUrl?: string }) => void;
  children?: ReactNode;
}

export function ConnectorQuickConnect({
  publicSetup,
  activeConnectors,
  connectionBundlesByClient,
  quickBusyClientId,
  copiedKey,
  onCopy,
  onQuickConnect,
  onOpenConnectionSetup,
  children,
}: ConnectorQuickConnectProps) {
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
          <CopyField
            label="Briand MCP server URL (OAuth 2.1)"
            value={publicSetup.baseMcpUrl}
            copyKey="public-mcp-url"
            buttonLabel="Copy URL"
            ariaLabel="Public OAuth MCP Server URL"
            copiedKey={copiedKey}
            onCopy={onCopy}
          />
          <details style={{ marginTop: '0.5rem' }}>
            <summary className="text-button">OpenAPI Actions, Claude Code &amp; Codex OAuth setup</summary>
            <CopyField
              label="Public OpenAPI 3.1 Action URL (OAuth 2.1 — credential-free)"
              value={publicSetup.openApiUrl}
              copyKey="public-openapi-url"
              buttonLabel="Copy"
              ariaLabel="Public OpenAPI Action URL"
              copiedKey={copiedKey}
              onCopy={onCopy}
            />
            <CopyField
              label="Claude Code (OAuth 2.1)"
              value={publicSetup.claudeCodeCommand}
              copyKey="public-claude-code-cmd"
              buttonLabel="Copy"
              ariaLabel="Public Claude Code OAuth command"
              copiedKey={copiedKey}
              onCopy={onCopy}
            />
            <CopyField
              label="Codex (OAuth 2.1)"
              value={publicSetup.codexCommand || `codex mcp add briand --url ${publicSetup.baseMcpUrl}`}
              copyKey="public-codex-cmd"
              buttonLabel="Copy"
              ariaLabel="Public Codex OAuth command"
              copiedKey={copiedKey}
              onCopy={onCopy}
            />
            <p className="field-hint">
              Remote OAuth connections sync with your Enbox wallet; any local CLI SQLite drafts remain strictly private
              on your machine.
            </p>
          </details>
        </div>
      )}
      <div className="card-grid">
        {QUICK_CONNECT_PRESETS.map(preset => (
          <QuickConnectPresetCard
            key={preset.clientId}
            preset={preset}
            existing={activeConnectors.find(c => c.clientId === preset.clientId)}
            bundle={connectionBundlesByClient[preset.clientId] ?? publicSetup ?? undefined}
            isBusy={quickBusyClientId === preset.clientId}
            copiedKey={copiedKey}
            onCopy={onCopy}
            onQuickConnect={onQuickConnect}
            onOpenConnectionSetup={onOpenConnectionSetup}
          />
        ))}
      </div>
      {children}
    </section>
  );
}
