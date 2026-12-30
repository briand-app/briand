import { useEffect, useRef } from 'react';
import { ToolIcon, type SetupTarget } from './ToolIcon';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { type ConnectorConnectionBundle, presetKindForConnector, QUICK_CONNECT_PRESETS } from './connector-helpers';

export function CopyLabel({ copiedKey, copyKey, idle }: { copiedKey: string | null; copyKey: string; idle: string }) {
  return copiedKey === copyKey ? (
    <>
      <Check size={14} /> Copied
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
  buttonLabel = 'Copy',
  ariaLabel = label,
  copiedKey,
  copied,
  primary = false,
  onCopy,
}: {
  label: string;
  value: string;
  copyKey: string;
  buttonLabel?: string;
  ariaLabel?: string;
  copiedKey: string | null;
  copied?: boolean;
  primary?: boolean;
  onCopy: (key: string, text: string) => void;
}) {
  return (
    <label className="field">
      {label}
      <span className="code-field">
        <input readOnly aria-label={ariaLabel} value={value} onClick={e => e.currentTarget.select()} />
        <button
          type="button"
          className={`button ${primary ? 'primary' : 'secondary'} small`}
          onClick={() => onCopy(copyKey, value)}
        >
          {copied ? (
            <>
              <Check size={14} /> Copied
            </>
          ) : (
            <CopyLabel copiedKey={copiedKey} copyKey={copyKey} idle={buttonLabel} />
          )}
        </button>
      </span>
    </label>
  );
}

export function OAuthSnippetFields({
  connection,
  keyPrefix,
  includeOpenCode = false,
  copiedKey,
  onCopy,
}: {
  connection: ConnectorConnectionBundle;
  keyPrefix: string;
  includeOpenCode?: boolean;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
}) {
  const mcpEndpoint = connection.mcpUrl;
  const rows: Array<[string, string, string, string]> = [
    ['Claude Code (OAuth 2.1)', connection.claudeCodeCommand, 'claude-code-cmd', 'Claude Code CLI command'],
    [
      'Codex (OAuth 2.1)',
      connection.codexCommand || `codex mcp add briand --url ${mcpEndpoint}`,
      'codex-cmd',
      'Codex CLI command',
    ],
    ...(includeOpenCode
      ? [
          [
            'OpenCode (OAuth 2.1)',
            connection.openCodeCommand || `opencode mcp add briand --url ${mcpEndpoint}`,
            'opencode-cmd',
            'OpenCode CLI command',
          ] as [string, string, string, string],
        ]
      : []),
  ];
  return (
    <>
      {rows.map(([label, value, suffix, ariaLabel]) => (
        <CopyField
          key={suffix}
          label={label}
          value={value}
          copyKey={`${keyPrefix}-${suffix}`}
          ariaLabel={ariaLabel}
          copiedKey={copiedKey}
          onCopy={onCopy}
        />
      ))}
    </>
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
        <li>Sign in with your Enbox Wallet when prompted.</li>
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
          Choose <strong>Add a custom app</strong>, paste the Briand MCP URL, and sign in with Enbox Wallet.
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
          Name it <strong>Briand</strong>, paste the Briand MCP URL, and sign in with Enbox Wallet.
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
      <li>Paste the Briand MCP URL below into {displayName}&apos;s MCP settings and sign in with Enbox Wallet.</li>
    </ol>
  );
}

interface ConnectorSetupCardProps {
  connector: SetupTarget;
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
  const setup = useRef<HTMLElement>(null);
  useEffect(() => {
    setup.current?.focus({ preventScroll: true });
    setup.current?.scrollIntoView({ block: 'start' });
  }, [connector]);

  const presetKind = presetKindForConnector(connector);
  const client = presetKind ?? connector.clientId.toLowerCase();
  const isChatGpt = presetKind === 'chatgpt' || (!presetKind && client.includes('chatgpt'));
  const isClaude = presetKind === 'claude' || (!presetKind && client.includes('claude'));
  const isCursor = presetKind === 'cursor' || (!presetKind && client.includes('cursor'));
  const mcpEndpoint = connection.mcpUrl;
  const openCodeCommand = connection.openCodeCommand || `opencode mcp add briand --url ${mcpEndpoint}`;
  const matchedPreset = presetKind ? QUICK_CONNECT_PRESETS.find(preset => preset.kind === presetKind) : undefined;
  const webTargetUrl = isClaude
    ? connection.claudeWebSettingsUrl || matchedPreset?.webSettingsUrl || 'https://claude.ai/settings/connectors'
    : isChatGpt
      ? connection.chatGptWebSettingsUrl || matchedPreset?.webSettingsUrl || 'https://chatgpt.com/#settings/Connectors'
      : matchedPreset?.webSettingsUrl;
  const desktopJson = JSON.stringify({ mcpServers: { briand: { url: mcpEndpoint } } }, null, 2);
  const urlCopied = setupCopied || copiedKey === 'mcp-url' || copiedKey === `quick-${connector.clientId}`;

  return (
    <section
      ref={setup}
      tabIndex={-1}
      className="setup-card"
      data-testid="connector-setup-card"
      aria-label={`Finish setting up ${connector.displayName}`}
    >
      <div className="setup-card-header">
        <strong>
          <ToolIcon tool={connector} />
          {urlCopied
            ? `${connector.displayName} is ready — Briand server URL copied`
            : `${connector.displayName} is ready for setup`}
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

      <CopyField
        label="Briand MCP URL"
        value={mcpEndpoint}
        copyKey="mcp-url"
        buttonLabel="Copy URL"
        ariaLabel="Briand MCP URL"
        copiedKey={copiedKey}
        copied={urlCopied}
        primary
        onCopy={onCopy}
      />
      {client === 'opencode' && (
        <CopyField
          label="OpenCode command"
          value={openCodeCommand}
          copyKey="opencode-command"
          buttonLabel="Copy command"
          ariaLabel="OpenCode command"
          copiedKey={copiedKey}
          primary
          onCopy={onCopy}
        />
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
      <details>
        <summary>CLI &amp; editor setup (OAuth 2.1)</summary>
        <OAuthSnippetFields
          connection={connection}
          keyPrefix="setup"
          includeOpenCode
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
        This link contains no personal sign-in details. You can disconnect a tool at any time.
      </p>
    </section>
  );
}
