/**
 * Interactive MCP Apps widget for `memory_recall` (`ui://briand/memory-card-v1.html`).
 * Shows recalled memories with kind filter pills, conflict callouts, core context,
 * `Open in Briand`, and inline `Suggest edit` (stages owner review via `memory_propose`
 * with graceful fallback to a host follow-up message). Strictly self-contained (empty CSP)
 * and textContent-only (zero innerHTML).
 */
import { BRIAND_MARK_SVG } from './brand.js';
import { MCP_APP_BASE_CSS, MCP_APP_HOST_BRIDGE_JS } from './mcp-app-shell.js';

export const MEMORY_CARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${MCP_APP_BASE_CSS}</style>
</head>
<body>
<main class="card" aria-live="polite">
  <header>
    <span class="mark">${BRIAND_MARK_SVG}</span>
    <div class="head-copy">
      <p class="brand">Briand<span>.</span></p>
      <h1 id="headline">Briand memories</h1>
      <div class="meta-row" id="meta-row" hidden></div>
    </div>
  </header>
  <p class="status" id="status"><span class="dot"></span><span id="status-text">Recalling memories…</span></p>
  <div class="callout" id="conflicts-box" hidden></div>
  <div class="filter-bar" id="kind-filters" hidden></div>
  <ul class="items" id="items" hidden></ul>
  <p class="empty" id="empty" hidden>No matching memories found.</p>
  <details class="extra" id="core-box" hidden>
    <summary id="core-summary">Core context</summary>
    <ul id="core-list"></ul>
  </details>
</main>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  let memories = [];
  let coreContext = [];
  let conflicts = [];
  let hasConflict = false;
  let profileName = '';
  let mode = '';
  let coverage = '';
  let selectedKind = 'all';
  let editingId = '';
  let editDraft = '';
  let editBusy = false;
  let editErrors = {};
  let proposedLinks = {};
  let loading = true;
  let errorText = '';
  let bridge = null;
  const resizeSafe = () => { if (bridge) bridge.resize(); };
  const safeUrl = (u) => bridge ? bridge.safeUrl(u) : '';

  const cap = (s) => s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
  const fmtDate = (iso) => {
    if (!iso) return '';
    const dt = new Date(iso);
    return Number.isNaN(dt.getTime()) ? '' : dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  };

  function render() {
    const meta = $('meta-row');
    meta.replaceChildren();
    if (!loading && !errorText) {
      if (profileName) {
        const pChip = document.createElement('span');
        pChip.className = 'chip';
        pChip.textContent = profileName;
        meta.append(pChip);
      }
      const cChip = document.createElement('span');
      cChip.className = 'chip';
      cChip.textContent = memories.length + (memories.length === 1 ? ' memory' : ' memories');
      meta.append(cChip);
      if (mode === 'history') {
        const hChip = document.createElement('span');
        hChip.className = 'chip';
        hChip.textContent = 'History';
        meta.append(hChip);
      }
      if (coverage === 'partial') {
        const p = document.createElement('span');
        p.className = 'chip warn';
        p.textContent = 'Partial';
        meta.append(p);
      }
    }
    meta.hidden = !meta.children.length;

    const showStatus = loading || Boolean(errorText);
    $('status').hidden = !showStatus;
    if (showStatus) {
      $('status').dataset.tone = errorText ? 'bad' : '';
      $('status').dataset.busy = String(loading && !errorText);
      $('status-text').textContent = errorText || 'Recalling memories…';
    }

    const cBox = $('conflicts-box');
    cBox.replaceChildren();
    if (!loading && hasConflict && conflicts.length > 0) {
      const heading = document.createElement('strong');
      heading.textContent = conflicts.length === 1 ? 'Conflicting memory found' : conflicts.length + ' conflicting memories found';
      cBox.append(heading);
      for (const conflict of conflicts) {
        const slot = document.createElement('div');
        slot.textContent = 'Slot: ' + (conflict.slotKey || 'memory');
        cBox.append(slot);
        const ul = document.createElement('ul');
        for (const cand of Array.isArray(conflict.candidates) ? conflict.candidates : []) {
          const li = document.createElement('li');
          li.textContent = (cand.content || '') + (cand.updatedAt ? ' (' + fmtDate(cand.updatedAt) + ')' : '');
          ul.append(li);
        }
        cBox.append(ul);
      }
    }
    cBox.hidden = !cBox.children.length;

    const kinds = Array.from(new Set(memories.map((m) => String(m.kind || 'fact'))));
    const kBar = $('kind-filters');
    kBar.replaceChildren();
    if (!loading && !errorText && kinds.length > 1) {
      for (const kind of ['all'].concat(kinds)) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pill-btn' + (selectedKind === kind ? ' is-active' : '');
        btn.textContent = kind === 'all' ? 'All' : cap(kind);
        btn.addEventListener('click', () => { selectedKind = kind; render(); });
        kBar.append(btn);
      }
    }
    kBar.hidden = !kBar.children.length;

    const visible = selectedKind === 'all'
      ? memories
      : memories.filter((m) => String(m.kind || 'fact') === selectedKind);

    const list = $('items');
    list.replaceChildren();
    if (!loading && !errorText) {
      for (const mem of visible) {
        const id = String(mem.id || '');
        const li = document.createElement('li');
        const head = document.createElement('div');
        head.className = 'row-head';
        const kindChip = document.createElement('span');
        kindChip.className = 'chip';
        kindChip.textContent = cap(String(mem.kind || 'fact'));
        head.append(kindChip);
        if (mem.status === 'superseded') {
          const sChip = document.createElement('span');
          sChip.className = 'chip warn';
          sChip.textContent = 'Superseded';
          head.append(sChip);
        }
        const dateStr = fmtDate(mem.updatedAt);
        if (dateStr) {
          const dSpan = document.createElement('span');
          dSpan.style.marginLeft = 'auto';
          dSpan.style.fontSize = '11.5px';
          dSpan.style.color = 'var(--ink-2)';
          dSpan.textContent = dateStr;
          head.append(dSpan);
        }
        li.append(head);

        const body = document.createElement('p');
        body.className = 'row-body';
        body.textContent = String(mem.content || '');
        li.append(body);

        if (proposedLinks[id]) {
          const info = proposedLinks[id];
          const okRow = document.createElement('div');
          okRow.className = 'row-actions';
          const badge = document.createElement('span');
          badge.className = 'chip ok';
          badge.textContent = info.label || 'Sent to Briand for review';
          okRow.append(badge);
          const url = bridge.safeUrl(info.url);
          if (url) {
            const linkBtn = document.createElement('button');
            linkBtn.type = 'button';
            linkBtn.className = 'link-btn';
            linkBtn.textContent = 'Review in Briand';
            linkBtn.addEventListener('click', () => { void bridge.openHostLink(url); });
            okRow.append(linkBtn);
          }
          li.append(okRow);
        }

        if (editingId === id) {
          const box = document.createElement('div');
          box.className = 'edit-box';
          const sendBtn = document.createElement('button');
          sendBtn.type = 'button';
          sendBtn.className = 'primary';
          sendBtn.disabled = editBusy || !editDraft.trim();
          sendBtn.textContent = editBusy ? 'Sending…' : 'Send for review';
          sendBtn.addEventListener('click', () => { void submitEdit(mem); });
          const ta = document.createElement('textarea');
          ta.rows = 2;
          ta.maxLength = 1000;
          ta.value = editDraft;
          ta.disabled = editBusy;
          ta.setAttribute('aria-label', 'Suggested memory correction');
          ta.addEventListener('input', (ev) => {
            editDraft = ev.target.value;
            sendBtn.disabled = editBusy || !editDraft.trim();
          });
          box.append(ta);
          if (editErrors[id]) {
            const err = document.createElement('span');
            err.style.fontSize = '12px';
            err.style.color = 'var(--bad)';
            err.textContent = editErrors[id];
            box.append(err);
          }
          const btns = document.createElement('div');
          btns.className = 'row-actions';
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.disabled = editBusy;
          cancelBtn.textContent = 'Cancel';
          cancelBtn.addEventListener('click', () => { editingId = ''; editDraft = ''; delete editErrors[id]; render(); });
          btns.append(sendBtn, cancelBtn);
          box.append(btns);
          li.append(box);
        }

        const actions = document.createElement('div');
        actions.className = 'row-actions';
        const citeUrl = safeUrl(mem.citationUrl);
        if (citeUrl) {
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'link-btn';
          openBtn.textContent = 'Open in Briand';
          openBtn.addEventListener('click', () => { void bridge.openHostLink(citeUrl); });
          actions.append(openBtn);
        }
        if (id && mem.status !== 'superseded' && editingId !== id && !proposedLinks[id]) {
          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'link-btn';
          editBtn.textContent = 'Suggest edit';
          editBtn.addEventListener('click', () => {
            editingId = id;
            editDraft = String(mem.content || '');
            delete editErrors[id];
            render();
          });
          actions.append(editBtn);
        }
        if (actions.children.length) li.append(actions);
        list.append(li);
      }
    }
    list.hidden = !list.children.length;
    $('empty').hidden = Boolean(loading || errorText || list.children.length > 0);

    const coreList = $('core-list');
    coreList.replaceChildren();
    for (const c of coreContext) {
      const li = document.createElement('li');
      li.textContent = String(c.content || '');
      coreList.append(li);
    }
    $('core-summary').textContent = 'Core context (' + coreContext.length + ')';
    $('core-box').hidden = Boolean(loading || errorText || !coreContext.length);
    resizeSafe();
  }

  async function submitEdit(mem) {
    const id = String(mem.id || '');
    const content = editDraft.trim();
    if (!id || !content || editBusy) return;
    editBusy = true;
    delete editErrors[id];
    render();
    try {
      const args = {
        content,
        kind: mem.kind || 'fact',
        category: mem.category || mem.kind || 'fact',
        supersedesId: id,
        idempotencyKey: 'widget-edit:' + id + ':' + Date.now(),
      };
      if (mem.expectedVersion) args.expectedVersion = mem.expectedVersion;
      if (mem.slotKey) args.slotKey = mem.slotKey;
      const res = await bridge.callHostTool('memory_propose', args);
      if (bridge.isClosed()) return;
      if (res && res.isError) {
        throw new Error((res.content && res.content[0] && res.content[0].text) || 'Memory update was refused.');
      }
      const data = (res && res.structuredContent) || {};
      proposedLinks[id] = {
        label: data.memoryState === 'confirmed' ? 'Updated in Briand' : 'Sent to Briand for review',
        url: data.reviewUrl || data.citationUrl || mem.citationUrl || '',
      };
      editingId = '';
      editDraft = '';
    } catch (_) {
      const sent = await bridge.sendHostFollowUp(
        'Please update my Briand memory "' + String(mem.content || '').slice(0, 80) + '" to: ' + content,
      );
      if (sent) {
        proposedLinks[id] = { label: 'Suggested in chat', url: mem.citationUrl || '' };
        editingId = '';
        editDraft = '';
      } else {
        editErrors[id] = 'Could not propose this change automatically. Open in Briand to edit.';
      }
    } finally {
      editBusy = false;
      render();
    }
  }

  function applyResult(result) {
    if (!result) return;
    loading = false;
    if (result.isError) {
      errorText = (result.content && result.content[0] && result.content[0].text) || 'Could not recall memories.';
      render();
      return;
    }
    const data = result.structuredContent || {};
    errorText = '';
    memories = Array.isArray(data.memories) ? data.memories : [];
    coreContext = Array.isArray(data.coreContext) ? data.coreContext : [];
    conflicts = Array.isArray(data.conflicts) ? data.conflicts : [];
    hasConflict = Boolean(data.conflict && conflicts.length);
    profileName = data.profile && data.profile.displayName && !data.profile.isPlaceholderDisplayName
      ? String(data.profile.displayName)
      : '';
    mode = data.mode ? String(data.mode) : '';
    coverage = data.coverage ? String(data.coverage) : '';
    selectedKind = 'all';
    render();
  }

  ${MCP_APP_HOST_BRIDGE_JS}
  bridge = createBriandBridge({
    name: 'briand-memory-card',
    version: '1.0.0',
    onToolResult: applyResult,
    onRender: render,
  });
})();
</script>
</body>
</html>
`;
