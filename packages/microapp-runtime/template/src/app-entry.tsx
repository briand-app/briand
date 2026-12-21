import React, { useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EnboxProvider, useEnboxConnection } from '@enbox/react';
import type { ApplicationRuntime } from '@enbox/browser';
import App from './App';
import { createDemoApplication } from './demo-application';
import { createLiveApplication, externalHostsOf, type AppBootData } from './runtime';

declare const __APP_CUSTOM_WALLET_UI__: boolean | undefined;

type StatusTone = 'idle' | 'live' | 'syncing' | 'warn' | 'error';
type ThemeMode = 'light' | 'dark';

let lastTrustedActivation = 0;
let activationListenersAttached = false;

function ensureTrustedActivationListeners() {
  if (activationListenersAttached) return;
  activationListenersAttached = true;
  document.addEventListener(
    'click',
    event => {
      if (event.isTrusted) lastTrustedActivation = Date.now();
    },
    true,
  );
  document.addEventListener(
    'pointerdown',
    event => {
      if (event.isTrusted) lastTrustedActivation = Date.now();
    },
    true,
  );
  document.addEventListener(
    'keydown',
    event => {
      if (event.isTrusted && (event.key === 'Enter' || event.key === ' ')) lastTrustedActivation = Date.now();
    },
    true,
  );
}

function requireTrustedActivation() {
  if (Date.now() - lastTrustedActivation > 2000) {
    throw new Error('Wallet connection requires a user click.');
  }
  lastTrustedActivation = 0;
}

const el = <T extends HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;

function truncateDid(did: string): string {
  return did.length <= 18 ? did : `${did.slice(0, 12)}…${did.slice(-4)}`;
}

let themeColorPalette: { light: string; dark: string } | undefined;

function syncThemeColorMeta(theme: ThemeMode) {
  const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
  if (!metas.length) return;
  if (!themeColorPalette) {
    const fallback = metas[0]?.content;
    const light = metas.find(meta => meta.media.includes('light'))?.content || fallback || '#f5f6f8';
    const dark = metas.find(meta => meta.media.includes('dark'))?.content || fallback || '#111318';
    themeColorPalette = { light, dark };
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

function applyTheme(theme: ThemeMode) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  syncThemeColorMeta(theme);
  const button = el('runtime-theme');
  if (button) button.textContent = theme === 'dark' ? 'Light mode' : 'Dark mode';
}

function setDockOpen(open: boolean) {
  const menu = el('runtime-dock-menu');
  const toggle = el<HTMLButtonElement>('runtime-dock-toggle');
  if (menu) menu.hidden = !open;
  if (toggle) toggle.setAttribute('aria-expanded', String(open));
}

function setStatus(message: string, tone: StatusTone = 'idle') {
  const status = el('runtime-status');
  if (status) status.textContent = message;
  const welcomeStatus = el('runtime-welcome-status');
  if (welcomeStatus) welcomeStatus.dataset.tone = tone;
  const dot = el('runtime-dot');
  if (dot) dot.dataset.state = tone;
}

function placeStatus(target: 'welcome' | 'dock') {
  const status = el('runtime-status');
  const slot = el(target === 'dock' ? 'runtime-dock-status' : 'runtime-welcome-status');
  if (status && slot && status.parentElement !== slot) {
    slot.replaceChildren(status);
  }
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
    if (this.state.error) {
      return (
        <main role="alert" style={{ padding: 24 }}>
          <p>{this.state.error}</p>
        </main>
      );
    }
    return this.props.children;
  }
}

function AppShell({ boot, container }: { boot: AppBootData; container: HTMLElement }) {
  const connection = useEnboxConnection();
  const [remountKey, setRemountKey] = useState(0);
  const [renderError, setRenderError] = useState<string>();
  const customWalletUi =
    (typeof __APP_CUSTOM_WALLET_UI__ === 'boolean' ? __APP_CUSTOM_WALLET_UI__ : false) && !renderError;

  useEffect(() => {
    const manifest = boot.manifest;
    document.title = manifest.name;
    const nameNode = el('runtime-name');
    if (nameNode) nameNode.textContent = manifest.name;
    const dockName = el('runtime-dock-name');
    if (dockName) dockName.textContent = manifest.name;
    const desc = el('runtime-description');
    if (desc) {
      desc.textContent = manifest.description || '';
      desc.hidden = !manifest.description;
    }
    const dockMode = el('runtime-dock-mode');
    if (dockMode) dockMode.textContent = boot.demo ? 'Preview mode' : 'Your Enbox wallet';

    const hosts = externalHostsOf(manifest);
    const note = hosts.length ? `External sources: ${hosts.join(', ')}. Only declared lookup fields are sent.` : '';
    for (const id of ['runtime-welcome-sources', 'runtime-dock-sources']) {
      const node = el(id);
      if (node) {
        node.textContent = note;
        node.hidden = !note;
      }
    }

    applyTheme(resolveTheme(manifest.appId));
    const media = matchMedia('(prefers-color-scheme: dark)');
    const onMediaChange = () => applyTheme(resolveTheme(manifest.appId));
    media.addEventListener('change', onMediaChange);

    const dockToggle = el('runtime-dock-toggle');
    const onToggleDock = () => {
      const menu = el('runtime-dock-menu');
      if (menu) setDockOpen(menu.hidden);
    };
    dockToggle?.addEventListener('click', onToggleDock);

    const themeBtn = el('runtime-theme');
    const onTheme = () => {
      const next: ThemeMode = resolveTheme(manifest.appId) === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem(`briand-app:${manifest.appId}:theme`, next);
      } catch {
        /* ignore */
      }
      applyTheme(next);
    };
    themeBtn?.addEventListener('click', onTheme);

    const refreshBtn = el('runtime-refresh');
    const onRefresh = () => {
      setDockOpen(false);
      setRemountKey(k => k + 1);
    };
    refreshBtn?.addEventListener('click', onRefresh);

    const onOutsideClick = (event: MouseEvent) => {
      const dock = el('runtime-dock');
      if (dock && !dock.hidden && event.target instanceof Node && !dock.contains(event.target)) {
        setDockOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const menu = el('runtime-dock-menu');
      if (event.key === 'Escape' && menu && !menu.hidden) setDockOpen(false);
    };
    document.addEventListener('click', onOutsideClick);
    document.addEventListener('keydown', onKeyDown);

    // Keep the floating status pill clear of app buttons/submit controls (e.g. drawer/modal footers)
    // for real users on both desktop and mobile.
    let dockRaf = 0;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const repositionDock = () => {
      dockRaf = 0;
      const dock = el('runtime-dock');
      const toggle = el('runtime-dock-toggle');
      const menu = el('runtime-dock-menu');
      const appRoot = el('app');
      if (!dock || !toggle || !appRoot || dock.hidden || (menu && !menu.hidden)) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (vw < 120 || vh < 120) return;
      const tRect = toggle.getBoundingClientRect();
      const w = Math.max(80, Math.min(vw - 28, tRect.width || 168));
      const h = Math.max(28, tRect.height || 34);
      const pad = 14;
      const controls = Array.from(
        appRoot.querySelectorAll<HTMLElement>(
          'button, input:not([type="hidden"]), select, textarea, a[href], label, summary, [role="button"], [role="tab"], [role="menuitem"], [tabindex]:not([tabindex="-1"])',
        ),
      );
      const rects: Array<{ left: number; right: number; top: number; bottom: number; priority: number }> = [];
      for (const ctrl of controls) {
        if (ctrl.closest('[hidden]')) continue;
        const r = ctrl.getBoundingClientRect();
        if (r.width < 4 || r.height < 4 || r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) continue;
        const style = getComputedStyle(ctrl);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
        const inModalOrForm = Boolean(ctrl.closest('form, [role="dialog"], dialog[open]'));
        rects.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, priority: inModalOrForm ? 4 : 1 });
      }
      const candidates: Array<{
        corner: '' | 'bottom-left' | 'bottom-center' | 'top-right' | 'top-left' | 'top-center';
        left: number;
        right: number;
        top: number;
        bottom: number;
      }> = [
        { corner: '', left: vw - pad - w, right: vw - pad, top: vh - pad - h, bottom: vh - pad },
        { corner: 'bottom-left', left: pad, right: pad + w, top: vh - pad - h, bottom: vh - pad },
        { corner: 'top-right', left: vw - pad - w, right: vw - pad, top: pad, bottom: pad + h },
        { corner: 'top-left', left: pad, right: pad + w, top: pad, bottom: pad + h },
        { corner: 'top-center', left: (vw - w) / 2, right: (vw + w) / 2, top: pad, bottom: pad + h },
        { corner: 'bottom-center', left: (vw - w) / 2, right: (vw + w) / 2, top: vh - pad - h, bottom: vh - pad },
      ];
      let bestCorner: '' | 'bottom-left' | 'bottom-center' | 'top-right' | 'top-left' | 'top-center' = '';
      let bestScore = Number.POSITIVE_INFINITY;
      for (const cand of candidates) {
        let score = 0;
        for (const r of rects) {
          if (
            cand.left < r.right + 6 &&
            cand.right > r.left - 6 &&
            cand.top < r.bottom + 6 &&
            cand.bottom > r.top - 6
          ) {
            score += r.priority;
          }
        }
        if (score < bestScore) {
          bestScore = score;
          bestCorner = cand.corner;
          if (score === 0) break;
        }
      }
      if (bestCorner) dock.dataset.dockCorner = bestCorner;
      else delete dock.dataset.dockCorner;
      // If every edge position still overlaps an interactive control (e.g. a full-width mobile drawer/form),
      // tuck the non-essential pill out of pointer reach until the control clears.
      if (bestScore > 0) {
        dock.dataset.dockTucked = 'true';
        toggle.tabIndex = -1;
      } else {
        delete dock.dataset.dockTucked;
        toggle.tabIndex = 0;
      }
    };
    const scheduleRepositionDock = (withSettle = false) => {
      if (!dockRaf) dockRaf = requestAnimationFrame(repositionDock);
      if (withSettle) {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(repositionDock, 260);
      }
    };
    const appRootEl = el('app');
    const onMutation = () => scheduleRepositionDock(true);
    const observer =
      appRootEl && typeof MutationObserver !== 'undefined' ? new MutationObserver(onMutation) : undefined;
    observer?.observe(appRootEl!, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'open', 'class', 'style', 'aria-hidden'],
    });
    const dockEl = el('runtime-dock');
    const dockObserver =
      dockEl && typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => scheduleRepositionDock(false))
        : undefined;
    dockObserver?.observe(dockEl!, { attributes: true, attributeFilter: ['hidden'] });
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => scheduleRepositionDock(false)) : undefined;
    if (appRootEl) resizeObserver?.observe(appRootEl);
    if (dockToggle) resizeObserver?.observe(dockToggle);
    const onSettleEvent = () => scheduleRepositionDock(false);
    window.addEventListener('resize', onSettleEvent, { passive: true });
    window.addEventListener('scroll', onSettleEvent, { passive: true, capture: true });
    document.addEventListener('focusin', onSettleEvent, { passive: true });
    document.addEventListener('animationend', onSettleEvent, { passive: true, capture: true });
    document.addEventListener('transitionend', onSettleEvent, { passive: true, capture: true });
    scheduleRepositionDock(true);

    return () => {
      if (dockRaf) cancelAnimationFrame(dockRaf);
      clearTimeout(settleTimer);
      observer?.disconnect();
      dockObserver?.disconnect();
      resizeObserver?.disconnect();
      window.removeEventListener('resize', onSettleEvent);
      window.removeEventListener('scroll', onSettleEvent, true);
      document.removeEventListener('focusin', onSettleEvent);
      document.removeEventListener('animationend', onSettleEvent, true);
      document.removeEventListener('transitionend', onSettleEvent, true);
      media.removeEventListener('change', onMediaChange);
      dockToggle?.removeEventListener('click', onToggleDock);
      themeBtn?.removeEventListener('click', onTheme);
      refreshBtn?.removeEventListener('click', onRefresh);
      document.removeEventListener('click', onOutsideClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [boot]);

  useEffect(() => {
    const connectBtn = el<HTMLButtonElement>('runtime-connect');
    const disconnectBtn = el<HTMLButtonElement>('runtime-disconnect');
    const welcomeDisconnectBtn = el<HTMLButtonElement>('runtime-welcome-disconnect');
    const copyDidBtn = el<HTMLButtonElement>('runtime-copy-did');

    const onConnect = () => {
      void connection.connect().catch(() => {
        /* surfaced via connection.connectionError */
      });
    };
    const onDisconnect = () => {
      setDockOpen(false);
      void connection.disconnect({ clearStorage: true }).catch(() => {
        /* surfaced via connection.connectionError */
      });
    };
    let copyTimer: ReturnType<typeof setTimeout> | undefined;
    const onCopyDid = async () => {
      if (!connection.did || !copyDidBtn) return;
      try {
        await navigator.clipboard.writeText(connection.did);
        copyDidBtn.textContent = 'Copied';
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => {
          copyDidBtn.textContent = 'Copy ID';
        }, 1500);
      } catch {
        /* ignore */
      }
    };

    connectBtn?.addEventListener('click', onConnect);
    disconnectBtn?.addEventListener('click', onDisconnect);
    welcomeDisconnectBtn?.addEventListener('click', onDisconnect);
    copyDidBtn?.addEventListener('click', onCopyDid);

    return () => {
      clearTimeout(copyTimer);
      connectBtn?.removeEventListener('click', onConnect);
      disconnectBtn?.removeEventListener('click', onDisconnect);
      welcomeDisconnectBtn?.removeEventListener('click', onDisconnect);
      copyDidBtn?.removeEventListener('click', onCopyDid);
    };
  }, [connection]);

  useEffect(() => {
    const active = connection.isConnected;
    const busy = connection.isConnecting || connection.isDisconnecting;
    const needsRepair = Boolean(connection.walletRepair);
    const showFallbackWelcome = !active && !customWalletUi;

    document.body.classList.toggle('is-disconnected', !active);
    document.body.classList.toggle('is-busy', busy);

    const welcome = el('runtime-welcome');
    if (welcome) welcome.hidden = !showFallbackWelcome;
    const dock = el('runtime-dock');
    if (dock) dock.hidden = !active;
    if (!active) setDockOpen(false);

    container.hidden = showFallbackWelcome;
    container.setAttribute('aria-busy', 'false');

    const connectBtn = el<HTMLButtonElement>('runtime-connect');
    if (connectBtn) {
      connectBtn.hidden = active;
      connectBtn.disabled = busy;
      connectBtn.textContent = needsRepair ? 'Renew access' : 'Connect wallet';
    }
    const canSignOut = !boot.demo && (active || needsRepair);
    const disconnectBtn = el('runtime-disconnect');
    if (disconnectBtn) disconnectBtn.hidden = !canSignOut;
    const welcomeDisconnectBtn = el('runtime-welcome-disconnect');
    if (welcomeDisconnectBtn) welcomeDisconnectBtn.hidden = busy || !canSignOut;
    const refreshBtn = el('runtime-refresh');
    if (refreshBtn) refreshBtn.hidden = !active;

    const didRow = el('runtime-did-row');
    const didNode = el('runtime-did');
    if (!boot.demo && connection.did && didRow && didNode) {
      didRow.hidden = false;
      didNode.textContent = truncateDid(connection.did);
      didNode.title = connection.did;
    } else if (didRow) {
      didRow.hidden = true;
    }

    placeStatus(active ? 'dock' : 'welcome');
    if (renderError) {
      setStatus(renderError, 'error');
    } else if (active) {
      if (boot.demo) {
        setStatus('Sample data preview', 'idle');
      } else if (connection.sync?.state === 'error') {
        setStatus('Sync issue', 'error');
      } else if (connection.sync?.connectivity === 'offline') {
        setStatus('Connected · Offline', 'idle');
      } else if (connection.sync?.state === 'syncing') {
        setStatus('Connected · Syncing…', 'syncing');
      } else {
        setStatus('Connected · Live', 'live');
      }
    } else if (busy) {
      setStatus(
        connection.isDisconnecting ? 'Disconnecting…' : 'Connecting your wallet…',
        connection.isDisconnecting ? 'idle' : 'syncing',
      );
    } else if (needsRepair) {
      setStatus('Wallet access has ended. Renew access to see your records.', 'warn');
    } else if (connection.connectionError) {
      setStatus(connection.connectionError.message || 'Wallet connection failed.', 'error');
    } else {
      setStatus('Connect your wallet to use this app with your own data.', 'idle');
    }
  }, [connection, boot.demo, customWalletUi, container, renderError]);

  const shouldRenderApp = connection.isConnected || customWalletUi;
  if (!shouldRenderApp) return null;

  return (
    <AppErrorBoundary
      key={remountKey}
      onError={message => {
        setRenderError(message);
      }}
    >
      <App />
    </AppErrorBoundary>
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
