/**
 * Shared hardened shell for Briand MCP Apps widgets (`ui://briand/*.html`).
 * Self-contained by design: zero external scripts/styles/network (empty CSP),
 * strict JSON-RPC 2.0 `ui/initialize` handshake with ChatGPT `window.openai`
 * Skybridge fallback, and textContent-only rendering helpers.
 */
import { BRIAND_MARK_SVG } from './brand.js';

export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

/** Validates links that inline cards may open (HTTPS or local dev HTTP only). */
export function safeCardUrl(u: unknown): string {
  if (typeof u !== 'string') return '';
  try {
    const parsed = new URL(u);
    if (parsed.protocol === 'https:') return parsed.href;
    if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'))
      return parsed.href;
  } catch {
    return '';
  }
  return '';
}

/** Extracts the inline script body from rendered widget HTML so server tests can compile it. */
export function extractWidgetScript(html: string): string {
  const match = html.match(/<script>([\s\S]*?)<\/script>/i);
  if (!match) throw new Error('MCP App widget HTML is missing an inline <script> block.');
  return match[1];
}

export const MCP_APP_BASE_CSS = `
  :root {
    --bg: var(--color-background-primary, #ffffff);
    --bg-soft: var(--color-background-secondary, #f6f1e7);
    --ink: var(--color-text-primary, #17182b);
    --ink-2: var(--color-text-secondary, #474a60);
    --line: var(--color-border-primary, #ece5d8);
    --accent: #2f4bf0;
    --accent-ink: #ffffff;
    --amber: #ffb627;
    --warn: var(--color-text-warning, #8a5a12);
    --warn-bg: #fef3dc;
    --ok: var(--color-text-success, #12684a);
    --bad: var(--color-text-danger, #a33a2b);
    --radius: var(--border-radius-lg, 12px);
    font-family: var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif);
    color-scheme: light;
  }
  :root[data-theme="dark"] { --accent: #9caeff; --accent-ink: #10143a; --warn-bg: #352911; --ok: var(--color-text-success, #7fd6ae); color-scheme: dark; }
  :root[data-theme="dark"]:not([data-host-colors]) { --bg: #191b2e; --bg-soft: #24263d; --ink: #f1efe9; --ink-2: #b9bbcc; --line: #34374f; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font-size: 14px; line-height: 1.45; }
  .card { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
  header { display: flex; align-items: center; gap: 10px; }
  .head-copy { min-width: 0; flex: 1; }
  .mark { width: 34px; height: 34px; flex-shrink: 0; }
  .mark svg { width: 100%; height: 100%; display: block; }
  .brand { margin: 0 0 1px; font-family: Georgia, 'Times New Roman', serif; font-weight: 700; font-size: 12px; letter-spacing: -.01em; color: var(--ink-2); }
  .brand span { color: var(--amber); }
  h1 { font-size: 15px; margin: 0; font-weight: 650; }
  .meta-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 2px; font-size: 12px; color: var(--ink-2); }
  .status { margin: 0; color: var(--ink-2); display: flex; align-items: center; gap: 8px; font-size: 13px; }
  .status[data-tone="ok"] { color: var(--ok); } .status[data-tone="bad"] { color: var(--bad); } .status[data-tone="wait"] { color: var(--warn); }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; flex-shrink: 0; }
  .status[data-busy="true"] .dot { animation: pulse 1.2s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: .3; } }
  .filter-bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .filter-bar input { flex: 1; min-width: 140px; font: inherit; font-size: 13px; padding: 6px 10px; border-radius: 9px; border: 1px solid var(--line); background: var(--bg); color: var(--ink); }
  .pill-btn { font: inherit; font-size: 12px; font-weight: 550; padding: 3px 10px; border-radius: 99px; border: 1px solid var(--line); background: var(--bg); color: var(--ink-2); cursor: pointer; }
  .pill-btn.is-active { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
  .chip { font-size: 12px; padding: 1px 8px; border-radius: 99px; background: var(--bg-soft); color: var(--ink-2); }
  .chip.warn { background: var(--warn-bg); color: var(--warn); }
  .chip.ok { color: var(--ok); }
  .items { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
  .items > li { padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }
  .items > li + li { border-top: 1px solid var(--line); }
  .row-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
  .row-title-btn { appearance: none; border: 0; padding: 0; margin: 0; background: transparent; color: var(--ink); font: inherit; font-weight: 600; text-align: left; cursor: pointer; flex: 1; min-width: 120px; }
  .row-title-btn:hover { text-decoration: underline; }
  .row-facts { display: flex; flex-wrap: wrap; gap: 4px; }
  .row-body { margin: 0; font-size: 13.5px; color: var(--ink); white-space: pre-wrap; overflow-wrap: anywhere; }
  .row-details { margin: 4px 0 0; padding: 8px 10px; border-radius: 8px; background: var(--bg-soft); font-size: 12.5px; display: grid; grid-template-columns: max-content 1fr; gap: 4px 10px; }
  .row-details dt { color: var(--ink-2); font-weight: 550; }
  .row-details dd { margin: 0; overflow-wrap: anywhere; }
  .row-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .row-date { margin-left: auto; font-size: 11.5px; color: var(--ink-2); }
  .edit-err { font-size: 12px; color: var(--bad); }
  .callout { border: 1px solid var(--line); border-radius: var(--radius); background: var(--warn-bg); color: var(--warn); padding: 9px 12px; font-size: 13px; display: flex; flex-direction: column; gap: 6px; }
  .callout strong { font-weight: 650; }
  .callout ul { margin: 0; padding-left: 18px; color: var(--ink); }
  .edit-box { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; border-radius: 9px; background: var(--bg-soft); }
  .edit-box textarea { width: 100%; font: inherit; font-size: 13px; padding: 7px 9px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); color: var(--ink); resize: vertical; }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  button, a.button { font: inherit; font-weight: 600; font-size: 13px; border-radius: 9px; padding: 7px 12px; cursor: pointer; border: 1px solid var(--line); background: var(--bg); color: var(--ink); text-decoration: none; }
  button.primary, a.button.primary { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
  button.link-btn { color: var(--ink-2); background: transparent; border-color: transparent; padding: 3px 6px; font-size: 12px; font-weight: 550; }
  button.link-btn:hover { color: var(--accent); text-decoration: underline; }
  button:disabled { opacity: .55; cursor: default; }
  details.extra { border: 1px solid var(--line); border-radius: var(--radius); padding: 8px 12px; font-size: 12.5px; color: var(--ink-2); }
  details.extra summary { cursor: pointer; font-weight: 600; color: var(--ink); }
  details.extra ul { margin: 6px 0 0; padding-left: 16px; display: flex; flex-direction: column; gap: 4px; color: var(--ink); }
  .empty { margin: 0; color: var(--ink-2); font-size: 13px; padding: 8px 0; }
  [hidden] { display: none !important; }
`;

/**
 * Shared client-side host bridge injected into Briand MCP Apps widgets.
 * Provides safeUrl, callHostTool, openHostLink, sendHostFollowUp, updateModelContext, and resize.
 */
export const MCP_APP_HOST_BRIDGE_JS = `
  ${safeCardUrl.toString()}
  function createBriandBridge(opts) {
    const host = window.parent;
    let nextId = 1, mcpAppsReady = false, torndown = false;
    const pending = new Map();
    const send = (message) => { if (!torndown) host.postMessage(Object.assign({ jsonrpc: '2.0' }, message), '*'); };
    const toolCallTimeout = (opts && opts.toolCallTimeoutMs) || 12000;
    const timeoutFor = (method) => method === 'tools/call' ? toolCallTimeout : method === 'ui/initialize' ? 4000 : 6000;
    const request = (method, params, timeoutMs) => new Promise((resolve, reject) => {
      if (torndown) return reject(new Error('Card closed'));
      const id = nextId++;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error('Host request timed out'));
      }, timeoutMs || timeoutFor(method));
      pending.set(id, { resolve, reject, timer });
      send({ id, method, params });
    });
    function withTimeout(promise, ms) {
      let timer;
      return Promise.race([
        Promise.resolve(promise),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Host request timed out')), ms); }),
      ]).finally(() => clearTimeout(timer));
    }
    function rejectAll(reason) {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
      pending.clear();
    }
    const safeUrl = safeCardUrl;
    const resize = () => {
      if (torndown) return;
      send({
        method: 'ui/notifications/size-changed',
        params: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight },
      });
    };
    const applyContext = (context) => {
      if (!context) return;
      if (context.theme) document.documentElement.dataset.theme = context.theme;
      const variables = context.styles && context.styles.variables;
      if (variables) {
        for (const [name, value] of Object.entries(variables)) {
          if (value) document.documentElement.style.setProperty(name, value);
        }
        document.documentElement.dataset.hostColors = '';
      }
    };
    async function callHostTool(name, args) {
      if (mcpAppsReady) return request('tools/call', { name, arguments: args });
      if (window.openai && typeof window.openai.callTool === 'function') {
        const res = await withTimeout(window.openai.callTool(name, args), toolCallTimeout);
        if (res && typeof res === 'object' && ('structuredContent' in res || 'isError' in res)) return res;
        return { structuredContent: res && typeof res === 'object' ? res : {} };
      }
      return request('tools/call', { name, arguments: args });
    }
    async function openHostLink(url) {
      const safe = safeUrl(url);
      if (!safe) return;
      if (mcpAppsReady) {
        try { await request('ui/open-link', { url: safe }); return; } catch (_) {}
      }
      if (window.openai && typeof window.openai.openExternal === 'function') {
        try { await withTimeout(window.openai.openExternal({ href: safe }), 6000); return; } catch (_) {}
      }
      window.open(safe, '_blank', 'noopener');
    }
    async function sendHostFollowUp(text) {
      if (mcpAppsReady) {
        try { await request('ui/message', { role: 'user', content: { type: 'text', text } }); return true; } catch (_) {}
      }
      if (window.openai && typeof window.openai.sendFollowUpMessage === 'function') {
        try { await withTimeout(window.openai.sendFollowUpMessage({ prompt: text }), 6000); return true; } catch (_) {}
      }
      return false;
    }
    async function updateModelContext(params) {
      if (!mcpAppsReady || torndown) return;
      try { await request('ui/update-model-context', params); } catch (_) {}
    }
    function syncOpenAiGlobals() {
      if (torndown || !window.openai) return;
      if (window.openai.theme) applyContext({ theme: window.openai.theme });
      if (window.openai.toolInput && typeof window.openai.toolInput === 'object' && opts.onToolInput) {
        opts.onToolInput(window.openai.toolInput);
      }
      if (window.openai.toolOutput && typeof window.openai.toolOutput === 'object' && opts.onToolResult) {
        opts.onToolResult({ structuredContent: window.openai.toolOutput });
      }
    }
    window.addEventListener('openai:set_globals', syncOpenAiGlobals);
    const ro = new ResizeObserver(resize);
    ro.observe(document.body);
    function teardown() {
      if (torndown) return;
      torndown = true;
      rejectAll('Card closed');
      ro.disconnect();
      window.removeEventListener('message', onMessage);
      window.removeEventListener('openai:set_globals', syncOpenAiGlobals);
      if (opts.onTeardown) opts.onTeardown();
    }
    function onMessage(event) {
      if (torndown || event.source !== host) return;
      const message = event.data;
      if (!message || message.jsonrpc !== '2.0') return;
      if (message.id !== undefined && !message.method) {
        const waiter = pending.get(message.id);
        if (!waiter) return;
        pending.delete(message.id);
        clearTimeout(waiter.timer);
        message.error ? waiter.reject(message.error) : waiter.resolve(message.result);
        return;
      }
      switch (message.method) {
        case 'ui/notifications/tool-input':
          if (opts.onToolInput && message.params && message.params.arguments && typeof message.params.arguments === 'object') {
            opts.onToolInput(message.params.arguments);
          } else if (opts.onToolInput && message.params && typeof message.params === 'object') {
            opts.onToolInput(message.params);
          }
          break;
        case 'ui/notifications/tool-result':
          if (opts.onToolResult) opts.onToolResult(message.params);
          break;
        case 'ui/notifications/host-context-changed':
          applyContext(message.params);
          if (opts.onRender) opts.onRender();
          break;
        case 'ui/resource-teardown':
          if (message.id !== undefined) send({ id: message.id, result: {} });
          teardown();
          break;
      }
    }
    window.addEventListener('message', onMessage);
    window.addEventListener('pagehide', teardown);
    request('ui/initialize', {
      protocolVersion: '2026-01-26',
      appInfo: { name: opts.name, version: opts.version || '1.0.0' },
      clientInfo: { name: opts.name, version: opts.version || '1.0.0' },
      appCapabilities: { availableDisplayModes: ['inline'] },
    }).then((result) => {
      if (torndown) return;
      mcpAppsReady = true;
      applyContext(result && result.hostContext);
      send({ method: 'ui/notifications/initialized', params: {} });
      if (opts.onRender) opts.onRender();
    }).catch(() => {
      if (torndown) return;
      syncOpenAiGlobals();
      if (opts.onRender) opts.onRender();
    });
    syncOpenAiGlobals();
    return { safeUrl, resize, callHostTool, openHostLink, sendHostFollowUp, updateModelContext, isMcpAppsReady: () => mcpAppsReady, isClosed: () => torndown };
  }
`;

const MCP_APP_DOM_HELPERS_JS = `
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text, ...kids) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    if (kids.length) n.append(...kids);
    return n;
  };
  const chip = (text, cls, title) => {
    const c = el('span', cls ? 'chip ' + cls : 'chip', text);
    if (title) c.title = title;
    return c;
  };
  const linkBtn = (text, onClick) => {
    const b = el('button', 'link-btn', text);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  };
  const setStatus = (show, text, tone, busy) => {
    $('status').hidden = !show;
    if (!show) return;
    $('status').dataset.tone = tone || '';
    $('status').dataset.busy = String(Boolean(busy));
    $('status-text').textContent = text;
  };
  const errText = (res, fallback) => (res && res.content && res.content[0] && res.content[0].text) || fallback;
  const fmtDate = (iso, withTime) => {
    if (!iso) return '';
    const day = /^(\\d{4})-(\\d{2})-(\\d{2})$/.exec(iso);
    const dt = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(iso);
    if (Number.isNaN(dt.getTime())) return '';
    return day || !withTime
      ? dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
      : dt.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  };
  let bridge = null;
  const safeUrl = (u) => (bridge ? bridge.safeUrl(u) : '');
  const resizeSafe = () => { if (bridge) bridge.resize(); };
`;

export function renderMcpAppCard(opts: {
  title: string;
  statusText: string;
  metaRow?: boolean;
  extraCss?: string;
  bodyHtml: string;
  scriptBody: string;
  bridgeOpts: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${MCP_APP_BASE_CSS}${opts.extraCss ?? ''}</style>
</head>
<body>
<main class="card" aria-live="polite">
  <header>
    <span class="mark">${BRIAND_MARK_SVG}</span>
    <div class="head-copy">
      <p class="brand">Briand<span>.</span></p>
      <h1 id="headline">${opts.title}</h1>${opts.metaRow ? '\n      <div class="meta-row" id="meta-row" hidden></div>' : ''}
    </div>
  </header>
  <p class="status" id="status"><span class="dot"></span><span id="status-text">${opts.statusText}</span></p>
${opts.bodyHtml}
</main>
<script>
(() => {
${MCP_APP_DOM_HELPERS_JS}
${opts.scriptBody}
${MCP_APP_HOST_BRIDGE_JS}
  bridge = createBriandBridge(${opts.bridgeOpts});
})();
</script>
</body>
</html>
`;
}
