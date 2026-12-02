/**
 * The MCP Apps card for Briand requests (`ui://briand/save-card-v1.html`). Hosts that support
 * MCP Apps (Claude, ChatGPT, VS Code, Goose, Gemini Enterprise) render it under the tool call:
 * what is being saved, the approval link and live progress. When the request settles it tells
 * the model through `ui/update-model-context`, so the conversation can continue without the
 * user retyping anything. Hosts without MCP Apps use the tool's text result instead.
 *
 * Self-contained by design: no external scripts, styles or network access (the default CSP),
 * and every value from a result is written with textContent.
 */
import { BRIAND_MARK_SVG } from './brand.js';

export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

export const SAVE_CARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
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
    --ok: var(--color-text-success, #12684a);
    --bad: var(--color-text-danger, #a33a2b);
    --radius: var(--border-radius-lg, 12px);
    font-family: var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif);
    color-scheme: light;
  }
  :root[data-theme="dark"] { --accent: #9caeff; --accent-ink: #10143a; --ok: var(--color-text-success, #7fd6ae); color-scheme: dark; }
  :root[data-theme="dark"]:not([data-host-colors]) { --bg: #191b2e; --bg-soft: #24263d; --ink: #f1efe9; --ink-2: #b9bbcc; --line: #34374f; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font-size: 14px; line-height: 1.45; }
  .card { padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
  header { display: flex; align-items: center; gap: 10px; }
  .mark { width: 34px; height: 34px; flex-shrink: 0; }
  .mark svg { width: 100%; height: 100%; display: block; }
  .brand { margin: 0 0 1px; font-family: Georgia, 'Times New Roman', serif; font-weight: 700; font-size: 12px; letter-spacing: -.01em; color: var(--ink-2); }
  .brand span { color: var(--amber); }
  h1 { font-size: 15px; margin: 0; font-weight: 650; }
  .status { margin: 0; color: var(--ink-2); display: flex; align-items: center; gap: 8px; }
  .status[data-tone="ok"] { color: var(--ok); } .status[data-tone="bad"] { color: var(--bad); } .status[data-tone="wait"] { color: var(--warn); }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; flex-shrink: 0; }
  .status[data-busy="true"] .dot { animation: pulse 1.2s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: .3; } }
  ul { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
  li { padding: 9px 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
  li + li { border-top: 1px solid var(--line); }
  li strong { font-weight: 600; }
  .chip { font-size: 12.5px; padding: 1px 8px; border-radius: 99px; background: var(--bg-soft); color: var(--ink-2); }
  .collection { margin-left: auto; font-size: 12px; color: var(--ink-2); }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; }
  button, a.button { font: inherit; font-weight: 600; font-size: 13.5px; border-radius: 9px; padding: 8px 14px; cursor: pointer; border: 1px solid var(--line); background: var(--bg); color: var(--ink); text-decoration: none; }
  button.primary, a.button.primary { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<main class="card" aria-live="polite">
  <header><span class="mark">${BRIAND_MARK_SVG}</span><div><p class="brand">Briand<span>.</span></p><h1 id="headline">Briand request</h1></div></header>
  <p class="status" id="status"><span class="dot"></span><span id="status-text">Waiting for Briand…</span></p>
  <ul id="items" hidden></ul>
  <div class="actions">
    <button class="primary" id="approve" hidden>Review in Briand</button>
    <button id="continue" hidden>Tell the assistant</button>
    <a class="button" id="open" target="_blank" rel="noopener noreferrer" hidden>Open</a>
  </div>
</main>
<script>
(() => {
  const host = window.parent;
  let nextId = 1, state = {}, polling = null, pollDelay = 4000, pollInFlight = false, pollErrors = 0, reported = '';
  const pending = new Map();
  const send = (message) => host.postMessage(Object.assign({ jsonrpc: '2.0' }, message), '*');
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
  const $ = (id) => document.getElementById(id);
  const waiting = (status) => status === 'waiting_permission' || status === 'waiting_review';
  const busy = (status) => status === 'queued' || status === 'running';
  const safeUrl = (u) => typeof u === 'string' && (/^https:\/\//i.test(u) || /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\//i.test(u)) ? u : '';

  function resize() {
    send({ method: 'ui/notifications/size-changed', params: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight } });
  }
  function applyContext(context) {
    if (!context) return;
    if (context.theme) document.documentElement.dataset.theme = context.theme;
    const variables = context.styles && context.styles.variables;
    if (variables) {
      for (const [name, value] of Object.entries(variables)) if (value) document.documentElement.style.setProperty(name, value);
      document.documentElement.dataset.hostColors = '';
    }
  }
  function render() {
    const s = state;
    $('headline').textContent = s.headline || (s.error ? 'Briand could not do that' : 'Briand request');
    const tone = s.error || s.status === 'failed' ? 'bad' : s.status === 'succeeded' ? 'ok' : waiting(s.status) ? 'wait' : '';
    $('status').dataset.tone = tone;
    $('status').dataset.busy = String(busy(s.status) || waiting(s.status));
    // Status sentences are written for the model; the card speaks to the person.
    const said = (s.message || '').replace(/^Waiting for the user to /, 'Waiting for you to ').replace(/^The user declined/, 'You declined');
    $('status-text').textContent = s.error || said || (busy(s.status) ? 'Working on it…' : 'Status: ' + (s.status || 'unknown'));
    const list = $('items');
    list.replaceChildren();
    for (const item of Array.isArray(s.items) ? s.items : []) {
      const row = document.createElement('li');
      const title = document.createElement('strong'); title.textContent = item.title || 'Record'; row.append(title);
      for (const fact of item.facts || []) { const chip = document.createElement('span'); chip.className = 'chip'; chip.textContent = fact; row.append(chip); }
      const where = document.createElement('span'); where.className = 'collection'; where.textContent = item.collection || ''; row.append(where);
      list.append(row);
    }
    list.hidden = !list.children.length;
    const safeApproval = safeUrl(s.approvalUrl);
    $('approve').hidden = !(waiting(s.status) && safeApproval);
    $('approve').textContent = s.status === 'waiting_permission' ? 'Allow in Briand' : 'Review in Briand';
    const published = safeUrl(s.publishedUrl);
    const link = published || safeUrl(s.previewUrl);
    $('open').hidden = !link;
    if (link) { $('open').href = link; $('open').textContent = published ? 'Open app' : 'Open preview'; }
    $('continue').hidden = !(reported && (s.status === 'succeeded' || s.status === 'cancelled' || s.status === 'failed'));
    resize();
  }
  async function report() {
    const key = state.jobId + ':' + state.status;
    if (reported === key || !state.jobId || busy(state.status) || waiting(state.status)) return;
    reported = key;
    const text = 'Briand update for request ' + state.jobId + ': ' + (state.message || state.status) + (state.headline ? ' (' + state.headline + ')' : '');
    try { await request('ui/update-model-context', { content: [{ type: 'text', text }], structuredContent: { jobId: state.jobId, status: state.status, message: state.message } }); } catch (_) {}
    render();
  }
  function accept(result) {
    if (!result) return;
    if (result.isError) {
      stopPolling();
      state = Object.assign({}, state, { error: (result.content && result.content[0] && result.content[0].text) || 'The request failed.' });
      render();
      return;
    }
    pollErrors = 0;
    const data = result.structuredContent || {};
    state = Object.assign({}, state, data, { error: '' });
    render();
    report();
    if ((waiting(state.status) || busy(state.status)) && state.jobId) startPolling(); else stopPolling();
  }
  function schedulePoll(started) {
    if (polling) clearTimeout(polling);
    polling = setTimeout(async () => {
      if (Date.now() - started > 15 * 60 * 1000 || (!waiting(state.status) && !busy(state.status)) || !state.jobId) return stopPolling();
      if (pollInFlight) return schedulePoll(started);
      pollInFlight = true;
      try {
        accept(await request('tools/call', { name: 'job_status', arguments: { jobId: state.jobId, waitSeconds: 20 } }));
      } catch (_) {
        pollErrors += 1;
        if (pollErrors >= 3) { stopPolling(); return; }
      } finally {
        pollInFlight = false;
      }
      if (polling !== null && (waiting(state.status) || busy(state.status)) && state.jobId) {
        pollDelay = Math.min(10000, Math.round(pollDelay * 1.5));
        schedulePoll(started);
      }
    }, pollDelay);
  }
  function startPolling() {
    if (polling) return;
    pollDelay = 4000;
    pollErrors = 0;
    schedulePoll(Date.now());
  }
  function stopPolling() { if (polling) clearTimeout(polling); polling = null; }

  $('approve').addEventListener('click', async () => {
    const target = safeUrl(state.approvalUrl);
    if (!target) return;
    try { await request('ui/open-link', { url: target }); }
    catch (_) { window.open(target, '_blank', 'noopener'); }
  });
  $('continue').addEventListener('click', async () => {
    const text = state.status === 'succeeded' ? 'Done in Briand. ' + (state.message || '') : 'I handled the Briand request. ' + (state.message || '');
    try { await request('ui/message', { role: 'user', content: { type: 'text', text: text.trim() } }); $('continue').hidden = true; resize(); } catch (_) {}
  });

  window.addEventListener('message', (event) => {
    if (event.source !== host) return;
    const message = event.data;
    if (!message || message.jsonrpc !== '2.0') return;
    if (message.id !== undefined && !message.method) {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      message.error ? waiter.reject(message.error) : waiter.resolve(message.result);
      return;
    }
    switch (message.method) {
      case 'ui/notifications/tool-result': accept(message.params); break;
      case 'ui/notifications/host-context-changed': applyContext(message.params); render(); break;
      case 'ui/resource-teardown': stopPolling(); if (message.id !== undefined) send({ id: message.id, result: {} }); break;
    }
  });

  request('ui/initialize', {
    protocolVersion: '2026-01-26',
    appInfo: { name: 'briand-save-card', version: '1.0.0' },
    clientInfo: { name: 'briand-save-card', version: '1.0.0' },
    appCapabilities: { availableDisplayModes: ['inline'] },
  }).then((result) => {
    applyContext(result && result.hostContext);
    send({ method: 'ui/notifications/initialized', params: {} });
    render();
  }).catch(() => render());
  new ResizeObserver(resize).observe(document.body);
})();
</script>
</body>
</html>
`;
