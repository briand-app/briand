import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { EnboxProvider, useEnboxConnection } from '@enbox/react';
import type { ApplicationRuntime } from '@enbox/browser';
import App from './App';
import { validateRecord } from './compiled-validators.cjs';
import { createDemoApplication } from './demo-application';
import { createLiveApplication, externalHostsOf, setRecordValidator, type AppBootData } from './runtime';

setRecordValidator(validateRecord);

declare const __APP_CUSTOM_WALLET_UI__: boolean | undefined;

type StatusTone = 'idle' | 'live' | 'syncing' | 'warn' | 'error';
type ThemeMode = 'light' | 'dark';

let lastTrustedActivation = 0;
let activationListenersAttached = false;

function ensureTrustedActivationListeners() {
  if (activationListenersAttached) return;
  activationListenersAttached = true;
  const mark = (event: Event) => {
    if (event.isTrusted) lastTrustedActivation = Date.now();
  };
  document.addEventListener('click', mark, true);
  document.addEventListener('pointerdown', mark, true);
  document.addEventListener(
    'keydown',
    e => {
      if (e.isTrusted && (e.key === 'Enter' || e.key === ' ')) lastTrustedActivation = Date.now();
    },
    true,
  );
}

function requireTrustedActivation() {
  if (Date.now() - lastTrustedActivation > 2000) throw new Error('Wallet connection requires a user click.');
  lastTrustedActivation = 0;
}

const truncateDid = (did: string) => (did.length <= 18 ? did : `${did.slice(0, 12)}…${did.slice(-4)}`);

let themeColorPalette: { light: string; dark: string } | undefined;

function applyTheme(theme: ThemeMode) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
  if (!metas.length) return;
  if (!themeColorPalette) {
    const fallback = metas[0]?.content;
    themeColorPalette = {
      light: metas.find(m => m.media.includes('light'))?.content || fallback || '#f5f6f8',
      dark: metas.find(m => m.media.includes('dark'))?.content || fallback || '#111318',
    };
  }
  const [primary, ...extras] = metas;
  primary.removeAttribute('media');
  primary.setAttribute('content', themeColorPalette[theme]);
  for (const extra of extras) extra.remove();
}

function resolveTheme(appId: string): ThemeMode {
  try {
    const saved = localStorage.getItem(`briand-app:${appId}:theme`);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    /* ignore */
  }
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function computeStatus(
  demo: boolean,
  connection: ReturnType<typeof useEnboxConnection>,
  renderError?: string,
): [string, StatusTone] {
  if (renderError) return [renderError, 'error'];
  if (connection.isConnected) {
    if (demo) return ['Sample data preview', 'idle'];
    if (connection.sync?.state === 'error') return ['Sync issue', 'error'];
    if (connection.sync?.connectivity === 'offline') return ['Connected · Offline', 'idle'];
    if (connection.sync?.state === 'syncing') return ['Connected · Syncing…', 'syncing'];
    return ['Connected · Live', 'live'];
  }
  if (connection.isDisconnecting) return ['Disconnecting…', 'idle'];
  if (connection.isConnecting) return ['Connecting your wallet…', 'syncing'];
  if (connection.walletRepair) return ['Wallet access has ended. Renew access to see your records.', 'warn'];
  if (connection.connectionError) return [connection.connectionError.message || 'Wallet connection failed.', 'error'];
  return ['Connect your wallet to use this app with your own data.', 'idle'];
}

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode; onError: (message: string) => void },
  { error?: string }
> {
  state: { error?: string } = {};
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : 'The app could not render.' };
  }
  componentDidCatch(error: unknown) {
    this.props.onError(error instanceof Error ? error.message : 'The app could not render.');
  }
  render() {
    return this.state.error ? (
      <main role="alert" style={{ padding: 24 }}>
        <p>{this.state.error}</p>
      </main>
    ) : (
      this.props.children
    );
  }
}

function AppShell({ boot, container }: { boot: AppBootData; container: HTMLElement }) {
  const connection = useEnboxConnection();
  const [remountKey, setRemountKey] = useState(0);
  const [renderError, setRenderError] = useState<string>();
  const [dockOpen, setDockOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [theme, setTheme] = useState<ThemeMode>(() => resolveTheme(boot.manifest.appId));
  const dockRef = useRef<HTMLElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const customWalletUi =
    (typeof __APP_CUSTOM_WALLET_UI__ === 'boolean' ? __APP_CUSTOM_WALLET_UI__ : false) && !renderError;
  const active = connection.isConnected;
  const busy = connection.isConnecting || connection.isDisconnecting;
  const needsRepair = Boolean(connection.walletRepair);
  const showFallbackWelcome = !active && !customWalletUi;
  const canSignOut = !boot.demo && (active || needsRepair);
  const hosts = externalHostsOf(boot.manifest);
  const sourcesNote = hosts.length
    ? `External sources: ${hosts.join(', ')}. Only declared lookup fields are sent.`
    : '';
  const [statusMessage, statusTone] = computeStatus(boot.demo, connection, renderError);

  useLayoutEffect(() => {
    document.title = boot.manifest.name;
    document.body.classList.toggle('is-disconnected', !active);
    document.body.classList.toggle('is-busy', busy);
    container.hidden = showFallbackWelcome;
    container.setAttribute('aria-busy', 'false');
    if (!active) setDockOpen(false);
  }, [boot.manifest.name, active, busy, showFallbackWelcome, container]);

  useLayoutEffect(() => applyTheme(theme), [theme]);

  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setTheme(resolveTheme(boot.manifest.appId));
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [boot.manifest.appId]);

  useEffect(() => {
    if (!dockOpen) return;
    const onClick = (e: MouseEvent) => {
      if (e.target instanceof Node && !dockRef.current?.contains(e.target)) setDockOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDockOpen(false);
    };
    document.addEventListener('click', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [dockOpen]);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  const onDisconnect = () => {
    setDockOpen(false);
    void connection.disconnect({ clearStorage: true }).catch(() => {});
  };
  const onToggleTheme = () => {
    const next: ThemeMode = theme === 'dark' ? 'light' : 'dark';
    try {
      localStorage.setItem(`briand-app:${boot.manifest.appId}:theme`, next);
    } catch {
      /* ignore */
    }
    setTheme(next);
  };
  const onCopyDid = async () => {
    if (!connection.did) return;
    try {
      await navigator.clipboard.writeText(connection.did);
      setCopied(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  };

  return (
    <>
      {createPortal(
        <>
          {showFallbackWelcome ? (
            <main id="runtime-welcome">
              <section className="welcome-card" aria-labelledby="runtime-name">
                <div className="welcome-head">
                  <h1 id="runtime-name">{boot.manifest.name}</h1>
                  {boot.manifest.description ? <p id="runtime-description">{boot.manifest.description}</p> : null}
                </div>
                <div id="runtime-welcome-status" className="welcome-status" data-tone={statusTone}>
                  <span id="runtime-status" role="status">
                    {statusMessage}
                  </span>
                </div>
                <div className="welcome-actions">
                  <button
                    id="runtime-connect"
                    type="button"
                    disabled={busy}
                    onClick={() => void connection.connect().catch(() => {})}
                  >
                    {needsRepair ? 'Renew access' : 'Connect wallet'}
                  </button>
                  {!busy && canSignOut ? (
                    <button id="runtime-welcome-disconnect" type="button" className="btn-subtle" onClick={onDisconnect}>
                      Sign out
                    </button>
                  ) : null}
                </div>
                {sourcesNote ? (
                  <p id="runtime-welcome-sources" className="welcome-sources">
                    {sourcesNote}
                  </p>
                ) : null}
              </section>
            </main>
          ) : null}
          {active ? (
            <aside id="runtime-dock" ref={dockRef} aria-label="App and wallet controls">
              <div id="runtime-dock-menu" className="dock-menu" hidden={!dockOpen}>
                <div className="dock-head">
                  <strong id="runtime-dock-name">{boot.manifest.name}</strong>
                  <span id="runtime-dock-mode" className="dock-mode">
                    {boot.demo ? 'Preview mode' : 'Your Enbox wallet'}
                  </span>
                </div>
                {!boot.demo && connection.did ? (
                  <div id="runtime-did-row" className="dock-did-row">
                    <code id="runtime-did" title={connection.did}>
                      {truncateDid(connection.did)}
                    </code>
                    <button
                      id="runtime-copy-did"
                      type="button"
                      className="dock-mini-btn"
                      onClick={() => void onCopyDid()}
                    >
                      {copied ? 'Copied' : 'Copy ID'}
                    </button>
                  </div>
                ) : null}
                {sourcesNote ? (
                  <p id="runtime-dock-sources" className="dock-sources">
                    {sourcesNote}
                  </p>
                ) : null}
                <div className="dock-actions">
                  <button id="runtime-theme" type="button" onClick={onToggleTheme}>
                    {theme === 'dark' ? 'Light mode' : 'Dark mode'}
                  </button>
                  <button
                    id="runtime-refresh"
                    type="button"
                    onClick={() => {
                      setDockOpen(false);
                      setRenderError(undefined);
                      setRemountKey(k => k + 1);
                    }}
                  >
                    Refresh
                  </button>
                  {canSignOut ? (
                    <button id="runtime-disconnect" type="button" className="btn-danger" onClick={onDisconnect}>
                      Disconnect
                    </button>
                  ) : null}
                </div>
              </div>
              <button
                id="runtime-dock-toggle"
                type="button"
                className="dock-pill"
                aria-expanded={dockOpen}
                aria-controls="runtime-dock-menu"
                onClick={() => setDockOpen(open => !open)}
              >
                <span id="runtime-dot" className="status-dot" data-state={statusTone} aria-hidden="true" />
                <span id="runtime-dock-status" className="dock-status">
                  <span id="runtime-status" role="status">
                    {statusMessage}
                  </span>
                </span>
              </button>
            </aside>
          ) : null}
        </>,
        document.body,
      )}
      {active || customWalletUi ? (
        <AppErrorBoundary key={remountKey} onError={setRenderError}>
          <App />
        </AppErrorBoundary>
      ) : null}
    </>
  );
}

let activeRoot: Root | undefined;
let activeApplication: ApplicationRuntime | undefined;

export function mountEnboxApp(
  container: HTMLElement,
  boot: AppBootData,
  customApplication?: ApplicationRuntime,
): { unmount: () => void; application: ApplicationRuntime } {
  ensureTrustedActivationListeners();
  activeRoot?.unmount();
  void activeApplication?.dispose().catch(() => {});

  const application = customApplication ?? (boot.demo ? createDemoApplication(boot) : createLiveApplication(boot));
  activeApplication = application;

  const root = createRoot(container);
  activeRoot = root;

  root.render(
    <EnboxProvider
      application={application}
      initializeOnMount={!boot.demo && !customApplication}
      beforeConnect={requireTrustedActivation}
      beforeDisconnect={requireTrustedActivation}
    >
      <AppShell boot={boot} container={container} />
    </EnboxProvider>,
  );

  return {
    application,
    unmount() {
      root.unmount();
      if (activeRoot === root) activeRoot = undefined;
      void application.dispose().catch(() => {});
    },
  };
}
