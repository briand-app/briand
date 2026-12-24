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
import { MCP_APP_MIME_TYPE, renderMcpAppCard, safeCardUrl } from './mcp-app-shell.js';

export { MCP_APP_MIME_TYPE, safeCardUrl };

export const SAVE_CARD_HTML = renderMcpAppCard({
  title: 'Briand request',
  statusText: 'Waiting for Briand…',
  extraCss: `
  .items > li { padding: 9px 12px; flex-direction: row; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
  .items > li strong { font-weight: 600; }
  .collection { margin-left: auto; font-size: 12px; color: var(--ink-2); }
  .question-form { display: flex; gap: 8px; align-items: center; }
  .question-form input { flex: 1; min-width: 0; font: inherit; font-size: 13.5px; padding: 8px 11px; border-radius: 9px; border: 1px solid var(--line); background: var(--bg); color: var(--ink); }
  button.subtle { color: var(--ink-2); }`,
  bodyHtml: `  <ul class="items" id="items" hidden></ul>
  <div class="question-form" id="answer-form" hidden>
    <input id="answer-input" type="text" maxlength="2000" placeholder="Type your answer…" autocomplete="off" aria-label="Answer to Briand">
    <button class="primary" type="button" id="answer-submit">Send answer</button>
  </div>
  <div class="actions">
    <button class="primary" id="approve" hidden>Review in Briand</button>
    <button id="continue" hidden>Tell the assistant</button>
    <a class="button" id="open" target="_blank" rel="noopener noreferrer" hidden>Open</a>
    <button class="subtle" id="cancel" type="button" hidden>Cancel</button>
  </div>`,
  scriptBody: `  let state = {}, polling = null, pollDelay = 2500, pollInFlight = false, pollErrors = 0, reported = '', actionBusy = false, jobEpoch = 0;
  const answeredKeys = new Set();
  const isClosed = () => Boolean(bridge && bridge.isClosed());
  const waiting = (status) => status === 'waiting_permission' || status === 'waiting_review';
  const busy = (status) => status === 'queued' || status === 'running';
  const isOwnerOnlyDecision = (s) =>
    Boolean(s && Array.isArray(s.sharingApprovals) && s.sharingApprovals.length > 0) ||
    Boolean(s && s.status === 'waiting_permission');
  const questionKeyFor = (s) =>
    s && s.jobId && typeof s.question === 'string' && s.question.trim()
      ? s.jobId + ':' + (typeof s.questionRound === 'number' ? s.questionRound : '') + ':' + s.question.trim()
      : '';

  function render() {
    const s = state;
    $('headline').textContent = s.headline || (s.error ? 'Briand could not do that' : 'Briand request');
    const tone = s.error || s.status === 'failed' ? 'bad' : s.status === 'succeeded' ? 'ok' : waiting(s.status) ? 'wait' : '';
    const said = (s.message || '').replace(/^Waiting for the user to /, 'Waiting for you to ').replace(/^The user declined/, 'You declined');
    setStatus(true, s.error || said || (busy(s.status) ? 'Working on it…' : 'Status: ' + (s.status || 'unknown')), tone, busy(s.status) || waiting(s.status));
    const list = $('items');
    list.replaceChildren();
    for (const item of Array.isArray(s.items) ? s.items : []) {
      const row = el('li', '', undefined, el('strong', '', item.title || 'Record'));
      for (const fact of item.facts || []) row.append(chip(fact));
      row.append(el('span', 'collection', item.collection || ''));
      list.append(row);
    }
    list.hidden = !list.children.length;
    const qKey = questionKeyFor(s);
    const hasQuestion = !isOwnerOnlyDecision(s) && s.status === 'waiting_review' && Boolean(qKey) && !answeredKeys.has(qKey);
    $('answer-form').hidden = !hasQuestion;
    $('answer-submit').disabled = actionBusy;
    const ownerLink = safeUrl(s.approvalUrl) || (s.error ? safeUrl(s.activityUrl) : '');
    $('approve').hidden = !((waiting(s.status) || Boolean(s.error)) && Boolean(ownerLink));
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
      state = Object.assign({}, state, { error: errText(result, 'The request failed.') });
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
    const next = Object.assign({}, switchedJob ? {} : state, data, { error: '' });
    if (data.status && data.status !== 'waiting_review') {
      delete next.question;
      delete next.questionRound;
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

  async function runJobAction(payload, failMsg, opts) {
    if (!state.jobId || actionBusy) return;
    const epoch = jobEpoch;
    const submittedJobId = state.jobId;
    actionBusy = true;
    render();
    try {
      const res = await bridge.callHostTool('job_respond', Object.assign({ jobId: submittedJobId }, payload));
      if (isClosed() || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
      if ((!res || !res.isError) && opts && opts.onSuccess) opts.onSuccess();
      accept(res, epoch);
    } catch (_) {
      if (isClosed() || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
      try {
        const reconciled = await bridge.callHostTool('job_status', { jobId: submittedJobId, waitSeconds: 0 });
        if (isClosed() || epoch !== jobEpoch || state.jobId !== submittedJobId) return;
        const recData = (reconciled && reconciled.structuredContent) || {};
        if (!reconciled.isError && (!opts || !opts.reconciledCheck || opts.reconciledCheck(recData))) {
          if (opts && opts.onSuccess) opts.onSuccess();
          accept(reconciled, epoch);
          return;
        }
      } catch (_) {}
      state = Object.assign({}, state, { error: failMsg });
      render();
    } finally {
      if (!isClosed() && epoch === jobEpoch) {
        actionBusy = false;
        render();
      }
    }
  }

  $('approve').addEventListener('click', async () => {
    const target = safeUrl(state.approvalUrl) || safeUrl(state.activityUrl);
    if (target) await bridge.openHostLink(target);
  });
  $('open').addEventListener('click', (event) => {
    const target = safeUrl($('open').href);
    if (!target) return;
    if (bridge.isMcpAppsReady() || (window.openai && typeof window.openai.openExternal === 'function')) {
      event.preventDefault();
      void bridge.openHostLink(target);
    }
  });
  function submitAnswer() {
    const answer = $('answer-input').value.trim();
    const qKey = questionKeyFor(state);
    if (!answer || !qKey || answeredKeys.has(qKey)) return;
    const payload = { action: 'answer', answer };
    if ((state.question || '').trim()) payload.expectedQuestion = state.question.trim();
    if (typeof state.questionRound === 'number') payload.expectedRound = state.questionRound;
    void runJobAction(payload, 'Could not confirm your answer with the host. You can also reply in Briand.', {
      onSuccess: () => { answeredKeys.add(qKey); $('answer-input').value = ''; },
      reconciledCheck: (recData) => questionKeyFor(recData) !== qKey,
    });
  }
  $('answer-submit').addEventListener('click', submitAnswer);
  $('answer-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); submitAnswer(); }
  });
  $('cancel').addEventListener('click', () => {
    void runJobAction({ action: 'cancel' }, 'Could not cancel this request. Open it in Briand to finish.');
  });
  $('continue').addEventListener('click', async () => {
    const text = state.status === 'succeeded' ? 'Done in Briand. ' + (state.message || '') : 'I handled the Briand request. ' + (state.message || '');
    if (await bridge.sendHostFollowUp(text.trim())) {
      $('continue').hidden = true;
      resizeSafe();
    }
  });`,
  bridgeOpts: `{
    name: 'briand-save-card',
    version: '2.0.0',
    toolCallTimeoutMs: 9500,
    onToolResult: accept,
    onRender: render,
    onTeardown: stopPolling,
  }`,
});
