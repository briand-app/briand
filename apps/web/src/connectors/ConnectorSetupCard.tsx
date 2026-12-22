import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { Check, Copy, Download, ExternalLink } from 'lucide-react';
import { type ConnectorConnectionBundle, QUICK_CONNECT_PRESETS } from './connector-helpers';

export function CopyLabel({
  copiedKey,
  copyKey,
  idle,
  done = 'Copied',
}: {
  copiedKey: string | null;
  copyKey: string;
  idle: string;
  done?: string;
}) {
  return copiedKey === copyKey ? (
    <>
      <Check size={14} /> {done}
    </>
  ) : (
    <>
      <Copy size={14} /> {idle}
    </>
  );
}

export function CopyField({
  label,
  value,
  copyKey,
  buttonLabel,
  ariaLabel,
  copiedKey,
  onCopy,
}: {
  label: string;
  value: string;
  copyKey: string;
  buttonLabel: string;
  ariaLabel: string;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
}) {
  return (
    <label className="field">
      {label}
      <span className="code-field">
        <input readOnly aria-label={ariaLabel} value={value} onClick={e => e.currentTarget.select()} />
        <button type="button" className="button secondary small" onClick={() => onCopy(copyKey, value)}>
          <CopyLabel copiedKey={copiedKey} copyKey={copyKey} idle={buttonLabel} />
        </button>
      </span>
    </label>
  );
}

function SetupInstructions({
  client,
  displayName,
  isClaude,
  isChatGpt,
  isCursor,
  openCodeCommand,
}: {
  client: string;
  displayName: string;
  isClaude: boolean;
  isChatGpt: boolean;
  isCursor: boolean;
  openCodeCommand: string;
}) {
  if (isClaude) {
    return (
      <ol>
        <li>
          In Claude, choose <strong>Add custom connector</strong> and name it <strong>Briand</strong>.
        </li>
        <li>
          Paste the Briand MCP URL below and select <strong>Add</strong>.
        </li>
        <li>Sign in with your Enbox Wallet when Claude opens Briand&apos;s OAuth prompt.</li>
      </ol>
    );
  }
  if (isChatGpt) {
    return (
      <ol>
        <li>
          In ChatGPT open <strong>Settings → Apps → Advanced settings</strong> and turn on{' '}
          <strong>Developer mode</strong>.
        </li>
        <li>
          Back in <strong>Apps</strong>, choose <strong>Create app</strong>, name it <strong>Briand</strong>, paste the
          Briand MCP URL, and choose <strong>OAuth</strong>.
        </li>
        <li>
          Complete wallet approval when prompted, then turn on <strong>Briand</strong> in a chat from the{' '}
          <strong>+</strong> menu.
        </li>
      </ol>
    );
  }
  if (client === 'gemini') {
    return (
      <ol>
        <li>
          In Gemini on the web, open <strong>Settings &amp; help → Connected apps</strong>.
        </li>
        <li>
          Choose <strong>Add a custom app</strong>, paste the Briand MCP URL, and complete OAuth sign-in.
        </li>
      </ol>
    );
  }
  if (client === 'grok') {
    return (
      <ol>
        <li>
          In Grok&apos;s connectors page, choose <strong>New connector → Custom</strong>.
        </li>
        <li>
          Name it <strong>Briand</strong>, paste the Briand MCP URL, and finish OAuth sign-in.
        </li>
      </ol>
    );
  }
  if (client === 'opencode') {
    return (
      <ol>
        <li>
          Run this in your terminal: <code>{openCodeCommand}</code>
        </li>
        <li>Complete OAuth sign-in in your browser; OpenCode stores and refreshes its own token.</li>
      </ol>
    );
  }
  if (isCursor) {
    return (
      <ol>
        <li>
          Select <strong>Install in Cursor</strong> below (or copy the MCP URL), then approve OAuth sign-in when Cursor
          connects.
        </li>
      </ol>
    );
  }
  return (
    <ol>
      <li>Paste the Briand MCP URL below into {displayName}&apos;s MCP settings and complete OAuth sign-in.</li>
    </ol>
  );
}

interface ConnectorSetupCardProps {
  connector: ConnectorRegistrationEntry;
  connection: ConnectorConnectionBundle;
  setupCopied: boolean;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
  onDismiss: () => void;
}

export function ConnectorSetupCard({
  connector,
  connection,
  setupCopied,
  copiedKey,
  onCopy,
  onDismiss,
}: ConnectorSetupCardProps) {
  const client = connector.clientId.toLowerCase();
  const isChatGpt = client.includes('chatgpt');
  const isClaude = client.includes('claude');
  const isCursor = client.includes('cursor');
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
        <button type="button" className="text-button" onClick={onDismiss}>
          Done
        </button>
      </div>
      <SetupInstructions
        client={client}
        displayName={connector.displayName}
        isClaude={isClaude}
        isChatGpt={isChatGpt}
        isCursor={isCursor}
        openCodeCommand={openCodeCommand}
      />

      <label className="field">
        Briand MCP server URL (OAuth 2.1 — no embedded secrets)
        <span className="code-field">
          <input readOnly aria-label="Briand MCP URL" value={mcpEndpoint} onClick={e => e.currentTarget.select()} />
          <button type="button" className="button primary small" onClick={() => onCopy('mcp-url', mcpEndpoint)}>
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
              onClick={() => onCopy('opencode-command', openCodeCommand)}
            >
              <CopyLabel copiedKey={copiedKey} copyKey="opencode-command" idle="Copy command" />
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
            onClick={() => onCopy('mcp-url', mcpEndpoint)}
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
          <CopyField
            label="Custom GPT OpenAPI URL"
            value={connection.openApiUrl}
            copyKey="openapi-url"
            buttonLabel="Copy"
            ariaLabel="OpenAPI Action URL"
            copiedKey={copiedKey}
            onCopy={onCopy}
          />
        </details>
      )}
      <details>
        <summary>CLI &amp; editor setup (OAuth 2.1)</summary>
        <CopyField
          label="Claude Code command"
          value={connection.claudeCodeCommand}
          copyKey="cli-cmd"
          buttonLabel="Copy"
          ariaLabel="Claude Code CLI command"
          copiedKey={copiedKey}
          onCopy={onCopy}
        />
        <CopyField
          label="Codex command"
          value={codexCommand}
          copyKey="codex-cmd"
          buttonLabel="Copy"
          ariaLabel="Codex CLI command"
          copiedKey={copiedKey}
          onCopy={onCopy}
        />
        <CopyField
          label="OpenCode command"
          value={openCodeCommand}
          copyKey="opencode-dev-cmd"
          buttonLabel="Copy"
          ariaLabel="OpenCode CLI command"
          copiedKey={copiedKey}
          onCopy={onCopy}
        />
        <div className="card-actions">
          <button type="button" className="text-button" onClick={() => onCopy('desktop-json', desktopJson)}>
            <CopyLabel
              copiedKey={copiedKey}
              copyKey="desktop-json"
              idle="Copy JSON config for Cursor or Claude Desktop"
            />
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
