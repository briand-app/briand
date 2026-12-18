/**
 * The MCP Apps card for Briand requests (`ui://briand/save-card-v2.html`). Hosts that support
 * MCP Apps (Claude, ChatGPT, VS Code, Cursor, Goose, Gemini Enterprise) render it inline under
 * the tool call: what is being saved or built, the approval link, live progress, and interactive
 * actions (answering an app-builder question or cancelling a pending request). Includes a
 * lightweight `window.openai` fallback for ChatGPT Skybridge hosts.
 *
 * Self-contained by design: no external scripts, styles, or network access (empty CSP), and
 * every dynamic value is written with textContent.
 */
import { BRIAND_MARK_SVG } from './brand.js';

export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

/** Validates links that the inline card may open (HTTPS or local dev HTTP only). */
export function safeCardUrl(u: unknown): string {
  if (typeof u !== 'string') return '';
  try {
    const parsed = new URL(u);
    if (parsed.protocol === 'https:') return parsed.href;
    if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) return parsed.href;
  } catch {
    return '';
  }
  return '';
}

/** Extracts the inline script body from rendered card HTML so server tests can compile it. */
export function extractSaveCardScript(html: string): string {
  const match = html.match(/<script>([\s\S]*?)<\/script>/i);
  if (!match) throw new Error('Save card HTML is missing an inline <script> block.');
  return match[1];
}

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
  .question-form { display: flex; gap: 8px; align-items: center; }
  .question-form input { flex: 1; min-width: 0; font: inherit; font-size: 13.5px; padding: 8px 11px; border-radius: 9px; border: 1px solid var(--line); background: var(--bg); color: var(--ink); }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; }
  button, a.button { font: inherit; font-weight: 600; font-size: 13.5px; border-radius: 9px; padding: 8px 14px; cursor: pointer; border: 1px solid var(--line); background: var(--bg); color: var(--ink); text-decoration: none; }
  button.primary, a.button.primary { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
  button.subtle { color: var(--ink-2); }
  button:disabled { opacity: .55; cursor: default; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<main class="card" aria-live="polite">
  <header><span class="mark">${BRIAND_MARK_SVG}</span><div><p class="brand">Briand<span>.</span></p><h1 id="headline">Briand request</h1></div></header>
  <p class="status" id="status"><span class="dot"></span><span id="status-text">Waiting for Briand…</span></p>
  <ul id="items" hidden></ul>
  <div class="question-form" id="answer-form" hidden>
    <input id="answer-input" type="text" maxlength="2000" placeholder="Type your answer…" autocomplete="off" aria-label="Answer to Briand">
    <button class="primary" type="button" id="answer-submit">Send answer</button>
  </div>
  <div class="actions">
    <button class="primary" id="approve" hidden>Review in Briand</button>
    <button id="continue" hidden>Tell the assistant</button>
    <a class="button" id="open" target="_blank" rel="noopener noreferrer" hidden>Open</a>
    <button class="subtle" id="cancel" type="button" hidden>Cancel</button>
  </div>
</main>
<script>
(() => {
  const host = window.parent;
  let nextId = 1, state = {}, polling = null, pollDelay = 2500, pollInFlight = false, pollErrors = 0, reported = '', mcpAppsReady = false, actionBusy = false, torndown = false, jobEpoch = 0;
  const pending = new Map();
  const answeredKeys = new Set();
  const send = (message) => { if (!torndown) host.postMessage(Object.assign({ jsonrpc: '2.0' }, message), '*'); };
  const requestTimeoutFor = (method) => method === 'tools/call' ? 9500 : method === 'ui/initialize' ? 4000 : 6000;
  const request = (method, params, timeoutMs) => new Promise((resolve, reject) => {
    if (torndown) return reject(new Error('Card closed'));
    const id = nextId++;
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      reject(new Error('Host request timed out'));
    }, timeoutMs || requestTimeoutFor(method));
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
  function rejectAllPending(reason) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    pending.clear();
  }
  const $ = (id) => document.getElementById(id);
  const waiting = (status) => status === 'waiting_permission' || status === 'waiting_review';
  const busy = (status) => status === 'queued' || status === 'running';
  const safeUrl = (u) => {
    if (typeof u !== 'string') return '';
    try {
      const parsed = new URL(u);
      if (parsed.protocol === 'https:') return parsed.href;
      if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) return parsed.href;
    } catch (_) {}
    return '';
  };
  const isOwnerOnlyDecision = (s) =>
    Boolean(s && s.moduleProposal) ||
    Boolean(s && Array.isArray(s.sharingApprovals) && s.sharingApprovals.length > 0) ||
    Boolean(s && s.status === 'waiting_permission');
  const questionKeyFor = (s) => {
    if (!s || !s.jobId || typeof s.question !== 'string' || !s.question.trim()) return '';
    return s.jobId + ':' + (typeof s.questionRound === 'number' ? s.questionRound : '') + ':' + s.question.trim();
  };

  async function callHostTool(name, args) {
    if (mcpAppsReady) {
      return request('tools/call', { name, arguments: args });
    }
    if (window.openai && typeof window.openai.callTool === 'function') {
      const res = await withTimeout(window.openai.callTool(name, args), 9500);
      if (res && typeof res === 'object' && ('structuredContent' in res || 'isError' in res)) return res;
      return { structuredContent: res && typeof res === 'object' ? res : {} };
    }
    return request('tools/call', { name, arguments: args });
  }
  async function openHostLink(url) {
    if (mcpAppsReady) {
      try { await request('ui/open-link', { url }); return; } catch (_) {}
    }
    if (window.openai && typeof window.openai.openExternal === 'function') {
      try { await withTimeout(window.openai.openExternal({ href: url }), 6000); return; } catch (_) {}
    }
    window.open(url, '_blank', 'noopener');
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

  function resize() {
    if (torndown) return;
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
    const qKey = questionKeyFor(s);
    const hasQuestion = !isOwnerOnlyDecision(s) && s.status === 'waiting_review' && Boolean(qKey) && !answeredKeys.has(qKey);
    $('answer-form').hidden = !hasQuestion;
    $('answer-submit').disabled = actionBusy;
    const safeApproval = safeUrl(s.approvalUrl);
    const safeActivity = safeUrl(s.activityUrl);
    const ownerLink = safeApproval || (s.error ? safeActivity : '');
    $('approve').hidden = !((waiting(s.status) && Boolean(ownerLink)) || (Boolean(s.error) && Boolean(ownerLink)));
    $('approve').textContent = s.status === 'waiting_permission' ? 'Allow in Briand' : hasQuestion ? 'Answer in Briand' : s.error && !waiting(s.status) ? 'Open in Briand' : 'Review in Briand';
    $('approve').className = hasQuestion ? '' : 'primary';
    const published = safeUrl(s.publishedUrl);
    const link = published || safeUrl(s.previewUrl);
    $('open').hidden = !link;
    if (link) { $('open').href = link; $('open').textContent = published ? 'Open app' : 'Open preview'; }
    $('cancel').hidden = !((waiting(s.status) || busy(s.status)) && s.jobId);
    $('cancel').disabled = actionBusy;
    $('continue').hidden = !(reported && (s.status === 'succeeded' || s.status === 'cancelled' || s.status === 'failed'));
    resize();
  }
  async function report() {
    const key = state.jobId + ':' + state.status;
    if (torndown || reported === key || !state.jobId || busy(state.status) || waiting(state.status)) return;
    reported = key;
    const text = 'Briand update for request ' + state.jobId + ': ' + (state.message || state.status) + (state.headline ? ' (' + state.headline + ')' : '');
    if (mcpAppsReady) {
      try { await request('ui/update-model-context', { content: [{ type: 'text', text }], structuredContent: { jobId: state.jobId, status: state.status, message: state.message } }); } catch (_) {}
    }
    if (!torndown) render();
  }
  function accept(result, expectedEpoch) {
    if (torndown || !result) return;
    if (expectedEpoch !== undefined && expectedEpoch !== jobEpoch) return;
    if (result.isError) {
      stopPolling();
      state = Object.assign({}, state, { error: (result.content && result.content[0] && result.content[0].text) || 'The request failed.' });
      render();
      return;
    }
    const data = result.structuredContent || {};
    if (expectedEpoch !== undefined && data.jobId && state.jobId && data.jobId !== state.jobId) return;
    pollErrors = 0;
    const switchedJob = Boolean(data.jobId && state.jobId && data.jobId !== state.jobId);
    if (switchedJob) {
      jobEpoch += 1;
      stopPolling();
      reported = '';
      answeredKeys.clear();
      actionBusy = false;
    }
    const base = switchedJob ? {} : state;
    const next = Object.assign({}, base, data, { error: '' });
    if (data.status && data.status !== 'waiting_review') {
      delete next.question;
      delete next.questionRound;
      delete next.moduleProposal;
      delete next.sharingApprovals;
    }
    if (data.status && !waiting(data.status)) delete next.approvalUrl;
    state = next;
    render();
    report();
    if ((waiting(state.status) || busy(state.status)) && state.jobId) startPolling(); else stopPolling();
  }
  function schedulePoll(started, epoch) {
    if (torndown || epoch !== jobEpoch) return;
    if (polling) clearTimeout(polling);
    polling = setTimeout(async () => {
      polling = null;
      if (torndown || epoch !== jobEpoch || Date.now() - started > 15 * 60 * 1000 || (!waiting(state.status) && !busy(state.status)) || !state.jobId) return stopPolling();
      if (pollInFlight) return schedulePoll(started, epoch);
      const targetJobId = state.jobId;
      pollInFlight = true;
      try {
        const res = await callHostTool('job_status', { jobId: targetJobId, waitSeconds: 5 });
        if (torndown || epoch !== jobEpoch || state.jobId !== targetJobId) return;
        accept(res, epoch);
      } catch (_) {
        if (torndown || epoch !== jobEpoch) return;
        pollErrors += 1;
        if (pollErrors >= 3) {
          stopPolling();
          if (!state.error && (waiting(state.status) || busy(state.status))) {
            state = Object.assign({}, state, { error: 'Live status paused because the host did not respond. Open the request in Briand to continue.' });
            render();
          }
          return;
        }
      } finally {
        pollInFlight = false;
      }
      if (!torndown && epoch === jobEpoch && polling === null && (waiting(state.status) || busy(state.status)) && state.jobId) {
        pollDelay = Math.min(10000, Math.round(pollDelay * 1.5));
        schedulePoll(started, epoch);
      }
    }, pollDelay);
  }
  function startPolling() {
    if (torndown || polling || pollInFlight) return;
    pollDelay = 2500;
    pollErrors = 0;
    schedulePoll(Date.now(), jobEpoch);
  }
  function stopPolling() { if (polling) clearTimeout(polling); polling = null; }

  $('approve').addEventListener('click', async () => {
    const target = safeUrl(state.approvalUrl) || safeUrl(state.activityUrl);
    if (!target) return;
    await openHostLink(target);
  });
  $('open').addEventListener('click', (event) => {
    const target = safeUrl($('open').href);
    if (!target) return;
    if (mcpAppsReady || (window.openai && typeof window.openai.openExternal === 'function')) {
      event.preventDefault();
      void openHostLink(target);
    }
  });
  async function submitAnswer() {
    const answer = $('answer-input').value.trim();
    const qKey = questionKeyFor(state);
    if (!answer || !state.jobId || !qKey || actionBusy || answeredKeys.has(qKey)) return;
    const epoch = jobEpoch;
    const submittedJobId = state.jobId;
    const submittedQuestion = (state.question || '').trim();
    const submittedRound = state.questionRound;
    actionBusy = true;
    render();
    try {
      const payload = { jobId: submittedJobId, action: 'answer', answer, expectedQuestion: submittedQuestion };
      if (typeof submittedRound === 'number') payload.expectedRound = submittedRound;
      const res = await callHostTool('job_respond', payload);
      if (torndown || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
      if (!res || !res.isError) {
        answeredKeys.add(qKey);
        $('answer-input').value = '';
      }
      accept(res, epoch);
    } catch (_) {
      if (torndown || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
      try {
        const reconciled = await callHostTool('job_status', { jobId: submittedJobId, waitSeconds: 0 });
        if (torndown || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
        const recData = reconciled && reconciled.structuredContent ? reconciled.structuredContent : {};
        if (!reconciled.isError && questionKeyFor(recData) !== qKey) {
          answeredKeys.add(qKey);
          $('answer-input').value = '';
          accept(reconciled, epoch);
          return;
        }
      } catch (_) {}
      state = Object.assign({}, state, { error: 'Could not confirm your answer with the host. You can also reply in Briand.' });
      render();
    } finally {
      if (!torndown && epoch === jobEpoch) {
        actionBusy = false;
        render();
      }
    }
  }
  $('answer-submit').addEventListener('click', () => { void submitAnswer(); });
  $('answer-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void submitAnswer();
    }
  });
  $('cancel').addEventListener('click', async () => {
    if (!state.jobId || actionBusy) return;
    const epoch = jobEpoch;
    const submittedJobId = state.jobId;
    actionBusy = true;
    render();
    try {
      const res = await callHostTool('job_respond', { jobId: submittedJobId, action: 'cancel' });
      if (torndown || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
      accept(res, epoch);
    } catch (_) {
      if (torndown || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
      try {
        const reconciled = await callHostTool('job_status', { jobId: submittedJobId, waitSeconds: 0 });
        if (torndown || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
        if (!reconciled.isError) {
          accept(reconciled, epoch);
          return;
        }
      } catch (_) {}
      state = Object.assign({}, state, { error: 'Could not cancel this request. Open it in Briand to finish.' });
      render();
    } finally {
      if (!torndown && epoch === jobEpoch) {
        actionBusy = false;
        render();
      }
    }
  });
  $('continue').addEventListener('click', async () => {
    const text = state.status === 'succeeded' ? 'Done in Briand. ' + (state.message || '') : 'I handled the Briand request. ' + (state.message || '');
    if (await sendHostFollowUp(text.trim())) {
      $('continue').hidden = true;
      resize();
    }
  });

  function syncOpenAiGlobals() {
    if (torndown || !window.openai) return;
    if (window.openai.theme) applyContext({ theme: window.openai.theme });
    if (window.openai.toolOutput && typeof window.openai.toolOutput === 'object') {
      accept({ structuredContent: window.openai.toolOutput });
    }
  }
  window.addEventListener('openai:set_globals', syncOpenAiGlobals);

  const ro = new ResizeObserver(resize);
  ro.observe(document.body);
  function teardown() {
    if (torndown) return;
    torndown = true;
    stopPolling();
    rejectAllPending('Card closed');
    ro.disconnect();
    window.removeEventListener('message', onMessage);
    window.removeEventListener('openai:set_globals', syncOpenAiGlobals);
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
      case 'ui/notifications/tool-result': accept(message.params); break;
      case 'ui/notifications/host-context-changed': applyContext(message.params); render(); break;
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
    appInfo: { name: 'briand-save-card', version: '2.0.0' },
    clientInfo: { name: 'briand-save-card', version: '2.0.0' },
    appCapabilities: { availableDisplayModes: ['inline'] },
  }).then((result) => {
    if (torndown) return;
    mcpAppsReady = true;
    applyContext(result && result.hostContext);
    send({ method: 'ui/notifications/initialized', params: {} });
    render();
  }).catch(() => {
    if (torndown) return;
    syncOpenAiGlobals();
    render();
  });
  syncOpenAiGlobals();
})();
</script>
</body>
</html>
`;
