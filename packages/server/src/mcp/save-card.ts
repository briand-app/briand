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
import { MCP_APP_BASE_CSS, MCP_APP_HOST_BRIDGE_JS, MCP_APP_MIME_TYPE, safeCardUrl } from './mcp-app-shell.js';

export { MCP_APP_MIME_TYPE, safeCardUrl };

export const SAVE_CARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${MCP_APP_BASE_CSS}
  ul { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; }
  li { padding: 9px 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
  li + li { border-top: 1px solid var(--line); }
  li strong { font-weight: 600; }
  .collection { margin-left: auto; font-size: 12px; color: var(--ink-2); }
  .question-form { display: flex; gap: 8px; align-items: center; }
  .question-form input { flex: 1; min-width: 0; font: inherit; font-size: 13.5px; padding: 8px 11px; border-radius: 9px; border: 1px solid var(--line); background: var(--bg); color: var(--ink); }
  button.subtle { color: var(--ink-2); }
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
  const $ = (id) => document.getElementById(id);
  let state = {}, polling = null, pollDelay = 2500, pollInFlight = false, pollErrors = 0, reported = '', actionBusy = false, jobEpoch = 0;
  let bridge = null;
  const answeredKeys = new Set();
  const isClosed = () => Boolean(bridge && bridge.isClosed());
  const safeUrl = (u) => bridge ? bridge.safeUrl(u) : '';
  const resizeSafe = () => { if (bridge) bridge.resize(); };
  const waiting = (status) => status === 'waiting_permission' || status === 'waiting_review';
  const busy = (status) => status === 'queued' || status === 'running';
  const isOwnerOnlyDecision = (s) =>
    Boolean(s && s.moduleProposal) ||
    Boolean(s && Array.isArray(s.sharingApprovals) && s.sharingApprovals.length > 0) ||
    Boolean(s && s.status === 'waiting_permission');
  const questionKeyFor = (s) => {
    if (!s || !s.jobId || typeof s.question !== 'string' || !s.question.trim()) return '';
    return s.jobId + ':' + (typeof s.questionRound === 'number' ? s.questionRound : '') + ':' + s.question.trim();
  };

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
    resizeSafe();
  }
  async function report() {
    const key = state.jobId + ':' + state.status;
    if (isClosed() || reported === key || !state.jobId || busy(state.status) || waiting(state.status)) return;
    reported = key;
    const text = 'Briand update for request ' + state.jobId + ': ' + (state.message || state.status) + (state.headline ? ' (' + state.headline + ')' : '');
    if (bridge) {
      await bridge.updateModelContext({ content: [{ type: 'text', text }], structuredContent: { jobId: state.jobId, status: state.status, message: state.message } });
    }
    if (!isClosed()) render();
  }
  function accept(result, expectedEpoch) {
    if (isClosed() || !result) return;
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
    if (isClosed() || epoch !== jobEpoch) return;
    if (polling) clearTimeout(polling);
    polling = setTimeout(async () => {
      polling = null;
      if (isClosed() || epoch !== jobEpoch || Date.now() - started > 15 * 60 * 1000 || (!waiting(state.status) && !busy(state.status)) || !state.jobId) return stopPolling();
      if (pollInFlight) return schedulePoll(started, epoch);
      const targetJobId = state.jobId;
      pollInFlight = true;
      try {
        const res = await bridge.callHostTool('job_status', { jobId: targetJobId, waitSeconds: 5 });
        if (isClosed() || epoch !== jobEpoch || state.jobId !== targetJobId) return;
        accept(res, epoch);
      } catch (_) {
        if (isClosed() || epoch !== jobEpoch) return;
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
      if (!isClosed() && epoch === jobEpoch && polling === null && (waiting(state.status) || busy(state.status)) && state.jobId) {
        pollDelay = Math.min(10000, Math.round(pollDelay * 1.5));
        schedulePoll(started, epoch);
      }
    }, pollDelay);
  }
  function startPolling() {
    if (isClosed() || polling || pollInFlight) return;
    pollDelay = 2500;
    pollErrors = 0;
    schedulePoll(Date.now(), jobEpoch);
  }
  function stopPolling() { if (polling) clearTimeout(polling); polling = null; }

  $('approve').addEventListener('click', async () => {
    const target = safeUrl(state.approvalUrl) || safeUrl(state.activityUrl);
    if (!target) return;
    await bridge.openHostLink(target);
  });
  $('open').addEventListener('click', (event) => {
    const target = safeUrl($('open').href);
    if (!target) return;
    if (bridge.isMcpAppsReady() || (window.openai && typeof window.openai.openExternal === 'function')) {
      event.preventDefault();
      void bridge.openHostLink(target);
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
      const payload = { jobId: submittedJobId, action: 'answer', answer };
      if (submittedQuestion) payload.expectedQuestion = submittedQuestion;
      if (typeof submittedRound === 'number') payload.expectedRound = submittedRound;
      const res = await bridge.callHostTool('job_respond', payload);
      if (isClosed() || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
      if (!res || !res.isError) {
        answeredKeys.add(qKey);
        $('answer-input').value = '';
      }
      accept(res, epoch);
    } catch (_) {
      if (isClosed() || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
      try {
        const reconciled = await bridge.callHostTool('job_status', { jobId: submittedJobId, waitSeconds: 0 });
        if (isClosed() || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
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
      if (!isClosed() && epoch === jobEpoch) {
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
      const res = await bridge.callHostTool('job_respond', { jobId: submittedJobId, action: 'cancel' });
      if (isClosed() || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
      accept(res, epoch);
    } catch (_) {
      if (isClosed() || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
      try {
        const reconciled = await bridge.callHostTool('job_status', { jobId: submittedJobId, waitSeconds: 0 });
        if (isClosed() || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
        if (!reconciled.isError) {
          accept(reconciled, epoch);
          return;
        }
      } catch (_) {}
      state = Object.assign({}, state, { error: 'Could not cancel this request. Open it in Briand to finish.' });
      render();
    } finally {
      if (!isClosed() && epoch === jobEpoch) {
        actionBusy = false;
        render();
      }
    }
  });
  $('continue').addEventListener('click', async () => {
    const text = state.status === 'succeeded' ? 'Done in Briand. ' + (state.message || '') : 'I handled the Briand request. ' + (state.message || '');
    if (await bridge.sendHostFollowUp(text.trim())) {
      $('continue').hidden = true;
      resizeSafe();
    }
  });

  ${MCP_APP_HOST_BRIDGE_JS}
  bridge = createBriandBridge({
    name: 'briand-save-card',
    version: '2.0.0',
    toolCallTimeoutMs: 9500,
    onToolResult: accept,
    onRender: render,
    onTeardown: stopPolling,
  });
})();
</script>
</body>
</html>
`;
