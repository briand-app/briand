import { InitialTile } from '../shared/ui';
import type { ReactNode } from 'react';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { Check, ChevronDown, Copy, ExternalLink, Plug } from 'lucide-react';
import { type ConnectorConnectionBundle, QUICK_CONNECT_PRESETS, type QuickConnectPreset } from './connector-helpers';
import { CopyField, OAuthSnippetFields } from './ConnectorSetupCard';

type SetupTarget = Pick<ConnectorRegistrationEntry, 'clientId' | 'displayName'>;

interface QuickConnectPresetCardProps {
  preset: QuickConnectPreset;
  existing?: ConnectorRegistrationEntry;
  bundle?: ConnectorConnectionBundle;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
  onOpenConnectionSetup: (target: SetupTarget, options?: { openUrl?: string }) => void;
}

function QuickConnectPresetCard({
  preset,
  existing,
  bundle,
  copiedKey,
  onCopy,
  onOpenConnectionSetup,
}: QuickConnectPresetCardProps) {
  const justCopied = copiedKey === `quick-${preset.clientId}`;
  const hasExtraLinks = Boolean(existing && bundle && preset.kind === 'cursor' && bundle.vscodeDeepLink);

  return (
    <div className={`tool-card ${existing ? 'connected' : ''}`} data-testid={`quick-connect-${preset.clientId}`}>
      <div className="tool-card-header">
        <strong>
          <InitialTile label={preset.displayName} hueKey={preset.clientId} /> {preset.displayName}
        </strong>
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
          <button type="button" className="button secondary" onClick={() => onOpenConnectionSetup(preset)}>
            <Plug size={15} /> Connect {preset.displayName}
          </button>
        ) : preset.kind === 'cursor' && bundle?.cursorDeepLink ? (
          <>
            <a href={bundle.cursorDeepLink} className="button primary">
              <ExternalLink size={14} /> Install in Cursor
            </a>
            <button type="button" className="button secondary" onClick={() => onOpenConnectionSetup(existing)}>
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
        )}
      </div>
      {hasExtraLinks && bundle?.vscodeDeepLink && (
        <div className="tool-card-links">
          <a href={bundle.vscodeDeepLink} className="text-button">
            <ExternalLink size={13} /> Install in VS Code
          </a>
        </div>
      )}
    </div>
  );
}

interface ConnectorQuickConnectProps {
  publicSetup: ConnectorConnectionBundle | null;
  activeConnectors: ConnectorRegistrationEntry[];
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
  onOpenConnectionSetup: (target: SetupTarget, options?: { openUrl?: string }) => void;
  children?: ReactNode;
}

export function ConnectorQuickConnect({
  publicSetup,
  activeConnectors,
  copiedKey,
  onCopy,
  onOpenConnectionSetup,
  children,
}: ConnectorQuickConnectProps) {
  return (
    <section className="page-section" aria-labelledby="add-tool-heading">
      <div className="section-heading">
        <div>
          <h2 id="add-tool-heading">Add Briand to your AI tools</h2>
          <p>Choose a tool for step-by-step instructions.</p>
        </div>
      </div>
      <div className="card-grid">
        {QUICK_CONNECT_PRESETS.map(preset => (
          <QuickConnectPresetCard
            key={preset.clientId}
            preset={preset}
            existing={activeConnectors.find(c => c.clientId === preset.clientId)}
            bundle={publicSetup ?? undefined}
            copiedKey={copiedKey}
            onCopy={onCopy}
            onOpenConnectionSetup={onOpenConnectionSetup}
          />
        ))}
      </div>
      {children}
      {publicSetup && (
        <details className="collapsible manual-setup" data-testid="public-oauth-setup-bar">
          <summary>
            Manual setup and developer tools <ChevronDown size={16} className="chevron" />
          </summary>
          <div className="collapsible-body">
            <CopyField
              label="Briand MCP server URL (OAuth 2.1)"
              value={publicSetup.mcpUrl}
              copyKey="public-mcp-url"
              buttonLabel="Copy URL"
              ariaLabel="Public OAuth MCP Server URL"
              copiedKey={copiedKey}
              onCopy={onCopy}
            />
            <details style={{ marginTop: '0.5rem' }}>
              <summary className="text-button">Claude Code &amp; Codex OAuth setup</summary>
              <OAuthSnippetFields connection={publicSetup} keyPrefix="public" copiedKey={copiedKey} onCopy={onCopy} />
              <p className="field-hint">Remote OAuth connections sync with your Enbox wallet.</p>
            </details>
          </div>
        </details>
      )}
    </section>
  );
}
