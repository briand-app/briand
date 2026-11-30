import type { BridgeHost } from './bridge';

interface MountedPreviewApp {
  updateWalletState: (state: unknown) => void;
  notifyRecordsChanged: (module?: string, path?: string) => void;
  unmount: () => void;
}

const root = document.getElementById('app')!;
let port: MessagePort | undefined;
let mounted: MountedPreviewApp | undefined;
let rpcSeq = 0;
let lastTrustedActivation = 0;
const pendingRpc = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void }>();

document.addEventListener('click', event => {
  if (event.isTrusted) lastTrustedActivation = Date.now();
}, true);
document.addEventListener('pointerdown', event => {
  if (event.isTrusted) lastTrustedActivation = Date.now();
}, true);
document.addEventListener('keydown', event => {
  if (event.isTrusted && (event.key === 'Enter' || event.key === ' ')) lastTrustedActivation = Date.now();
}, true);

function applyTheme(theme: unknown) {
  if (theme !== 'light' && theme !== 'dark') return;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

function fail(message: string) {
  mounted?.unmount();
  mounted = undefined;
  root.replaceChildren(Object.assign(document.createElement('p'), { textContent: message }));
  port?.postMessage({ type: 'error', message });
}

addEventListener('message', async (event: MessageEvent) => {
  if (event.source === parent && event.data?.type === 'host-ready' && !port) {
    parent.postMessage({ type: 'frame-ready' }, '*');
    return;
  }
  if (event.source !== parent || event.data?.type !== 'initialize' || port || !event.ports[0]) return;
  port = event.ports[0];
  const { appSource, css, theme, wallet } = event.data;
  if (typeof appSource !== 'string' || appSource.length > 3_000_000 || typeof css !== 'string' || css.length > 150_000) {
    fail('Invalid app package.');
    return;
  }
  applyTheme(theme);

  const baseStyle = document.createElement('style');
  baseStyle.textContent = ':root{--bg:#ffffff;--surface:#ffffff;--surface-subtle:#f8f9fb;--ink:#111827;--ink-muted:#6b7280;--border:#e5e7eb;--accent:#2563eb;--accent-ink:#ffffff;--danger:#dc2626;--success:#16a34a;--warn:#d97706;--radius:10px;--shadow:0 1px 2px rgba(17,24,39,.05),0 10px 24px -12px rgba(17,24,39,.14)}@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#111318;--surface:#181b22;--surface-subtle:#1f242d;--ink:#f3f4f6;--ink-muted:#9ca3af;--border:#2d3340;--accent:#60a5fa;--accent-ink:#0b1120;--danger:#f87171;--success:#4ade80;--warn:#fbbf24;--shadow:0 1px 2px rgba(0,0,0,.28),0 14px 32px -14px rgba(0,0,0,.5)}}:root[data-theme="dark"]{--bg:#111318;--surface:#181b22;--surface-subtle:#1f242d;--ink:#f3f4f6;--ink-muted:#9ca3af;--border:#2d3340;--accent:#60a5fa;--accent-ink:#0b1120;--danger:#f87171;--success:#4ade80;--warn:#fbbf24;--shadow:0 1px 2px rgba(0,0,0,.28),0 14px 32px -14px rgba(0,0,0,.5)}*,*::before,*::after{box-sizing:border-box}html,body{margin:0;padding:0;min-height:100%;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;line-height:1.5;color:var(--ink);background:var(--bg);-webkit-font-smoothing:antialiased}#app{min-height:100%}input,select,textarea,button{font:inherit;color:inherit}:where(#app input:not([type="checkbox"]):not([type="radio"]),#app select,#app textarea){width:100%;max-width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:8px;background:var(--surface);color:var(--ink)}:where(#app button){cursor:pointer}:where(#app table){border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}@media(prefers-reduced-motion:reduce){*,::before,::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}}';
  const style = document.createElement('style');
  style.textContent = css;
  document.head.append(baseStyle, style);

  port.onmessage = reply => {
    const data = reply.data;
    if (data?.type === 'rpc-result' && typeof data.id === 'string') {
      const item = pendingRpc.get(data.id);
      if (!item) return;
      pendingRpc.delete(data.id);
      if (data.error) item.reject(new Error(String(data.error)));
      else item.resolve(data.result);
    } else if (data?.type === 'wallet-state') {
      mounted?.updateWalletState(data.state);
    } else if (data?.type === 'records-changed') {
      mounted?.notifyRecordsChanged(
        typeof data.module === 'string' ? data.module : undefined,
        typeof data.path === 'string' ? data.path : undefined,
      );
    } else if (data?.type === 'theme') {
      applyTheme(data.theme);
    }
  };

  const initialWallet = wallet && typeof wallet === 'object'
    ? wallet
    : { connected: true, connecting: false, reapprovalRequired: false, demo: true, status: '', appName: '', appDescription: '', externalHosts: [] };

  const host: BridgeHost = {
    initialWallet,
    request<T>(method: string, args: Record<string, unknown>) {
      if (method === 'wallet.connect' || method === 'wallet.disconnect') {
        if (Date.now() - lastTrustedActivation > 2000) {
          return Promise.reject(new Error('Wallet connection requires a user click.'));
        }
        lastTrustedActivation = 0;
      }
      const id = `preview-rpc-${++rpcSeq}`;
      return new Promise<T>((resolve, reject) => {
        pendingRpc.set(id, { resolve, reject });
        port!.postMessage({ type: 'rpc', id, method, args });
      });
    },
    onRendered(visible: boolean, handlesWallet: boolean) {
      port?.postMessage({ type: 'rendered', visible, handlesWallet });
    },
    onError(message: string) {
      port?.postMessage({ type: 'error', message });
    },
  };

  const url = URL.createObjectURL(new Blob([appSource], { type: 'text/javascript' }));
  try {
    const mod = (await import(url)) as { mountApp?: (el: HTMLElement, host: BridgeHost) => MountedPreviewApp };
    if (typeof mod?.mountApp !== 'function') {
      fail('The app bundle could not start.');
      return;
    }
    mounted = mod.mountApp(root, host);
  } catch (error) {
    fail(error instanceof Error ? error.message : 'The app could not start.');
  } finally {
    URL.revokeObjectURL(url);
  }
});

parent.postMessage({ type: 'frame-ready' }, '*');
