/**
 * Interactive MCP Apps widget for `memory_recall` (`ui://briand/memory-card-v1.html`).
 * Shows recalled memories with kind filter pills, conflict callouts, core context,
 * `Open in Briand`, and inline `Suggest edit` (stages owner review via `memory_propose`
 * with graceful fallback to a host follow-up message). Strictly self-contained (empty CSP)
 * and textContent-only (zero innerHTML).
 */
import { renderMcpAppCard } from './mcp-app-shell.js';

export const MEMORY_CARD_HTML = renderMcpAppCard({
  title: 'Briand memories',
  statusText: 'Recalling memories…',
  metaRow: true,
  bodyHtml: `  <div class="callout" id="conflicts-box" hidden></div>
  <div class="filter-bar" id="kind-filters" hidden></div>
  <ul class="items" id="items" hidden></ul>
  <p class="empty" id="empty" hidden>No matching memories found.</p>
  <details class="extra" id="core-box" hidden>
    <summary id="core-summary">Core context</summary>
    <ul id="core-list"></ul>
  </details>`,
  scriptBody: `  let memories = [], coreContext = [], conflicts = [], hasConflict = false, profileName = '', mode = '', coverage = '', selectedKind = 'all', editingId = '', editDraft = '', editBusy = false, editErrors = {}, proposedLinks = {}, loading = true, errorText = '';
  const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');

  function render() {
    const meta = $('meta-row');
    meta.replaceChildren();
    if (!loading && !errorText) {
      if (profileName) meta.append(chip(profileName));
      meta.append(chip(memories.length + (memories.length === 1 ? ' memory' : ' memories')));
      if (mode === 'history') meta.append(chip('History'));
      if (coverage === 'partial') meta.append(chip('Partial', 'warn'));
    }
    meta.hidden = !meta.children.length;

    setStatus(loading || Boolean(errorText), errorText || 'Recalling memories…', errorText ? 'bad' : '', loading && !errorText);

    const cBox = $('conflicts-box');
    cBox.replaceChildren();
    if (!loading && hasConflict && conflicts.length > 0) {
      cBox.append(el('strong', '', conflicts.length === 1 ? 'Conflicting memory found' : conflicts.length + ' conflicting memories found'));
      for (const conflict of conflicts) {
        cBox.append(el('div', '', 'Slot: ' + (conflict.slotKey || 'memory')));
        const ul = el('ul');
        for (const cand of Array.isArray(conflict.candidates) ? conflict.candidates : []) {
          ul.append(el('li', '', (cand.content || '') + (cand.updatedAt ? ' (' + fmtDate(cand.updatedAt) + ')' : '')));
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
        const btn = el('button', 'pill-btn' + (selectedKind === kind ? ' is-active' : ''), kind === 'all' ? 'All' : cap(kind));
        btn.type = 'button';
        btn.addEventListener('click', () => { selectedKind = kind; render(); });
        kBar.append(btn);
      }
    }
    kBar.hidden = !kBar.children.length;

    const visible = selectedKind === 'all' ? memories : memories.filter((m) => String(m.kind || 'fact') === selectedKind);
    const list = $('items');
    list.replaceChildren();
    if (!loading && !errorText) {
      for (const mem of visible) {
        const id = String(mem.id || '');
        const head = el('div', 'row-head', undefined, chip(cap(String(mem.kind || 'fact'))));
        if (mem.status === 'superseded') head.append(chip('Superseded', 'warn'));
        const dateStr = fmtDate(mem.updatedAt);
        if (dateStr) head.append(el('span', 'row-date', dateStr));
        const li = el('li', '', undefined, head, el('p', 'row-body', String(mem.content || '')));

        if (proposedLinks[id]) {
          const info = proposedLinks[id];
          const okRow = el('div', 'row-actions', undefined, chip(info.label || 'Sent to Briand for review', 'ok'));
          const url = safeUrl(info.url);
          if (url) okRow.append(linkBtn('Review in Briand', () => { void bridge.openHostLink(url); }));
          li.append(okRow);
        }

        if (editingId === id) {
          const sendBtn = el('button', 'primary', editBusy ? 'Sending…' : 'Send for review');
          sendBtn.type = 'button';
          sendBtn.disabled = editBusy || !editDraft.trim();
          sendBtn.addEventListener('click', () => { void submitEdit(mem); });
          const ta = el('textarea');
          ta.rows = 2; ta.maxLength = 1000; ta.value = editDraft; ta.disabled = editBusy;
          ta.setAttribute('aria-label', 'Suggested memory correction');
          ta.addEventListener('input', (ev) => {
            editDraft = ev.target.value;
            sendBtn.disabled = editBusy || !editDraft.trim();
          });
          const cancelBtn = el('button', '', 'Cancel');
          cancelBtn.type = 'button'; cancelBtn.disabled = editBusy;
          cancelBtn.addEventListener('click', () => { editingId = ''; editDraft = ''; delete editErrors[id]; render(); });
          const box = el('div', 'edit-box', undefined, ta);
          if (editErrors[id]) box.append(el('span', 'edit-err', editErrors[id]));
          box.append(el('div', 'row-actions', undefined, sendBtn, cancelBtn));
          li.append(box);
        }

        const actions = el('div', 'row-actions');
        const citeUrl = safeUrl(mem.citationUrl);
        if (citeUrl) actions.append(linkBtn('Open in Briand', () => { void bridge.openHostLink(citeUrl); }));
        if (id && mem.status !== 'superseded' && editingId !== id && !proposedLinks[id]) {
          actions.append(linkBtn('Suggest edit', () => { editingId = id; editDraft = String(mem.content || ''); delete editErrors[id]; render(); }));
        }
        if (actions.children.length) li.append(actions);
        list.append(li);
      }
    }
    list.hidden = !list.children.length;
    $('empty').hidden = Boolean(loading || errorText || list.children.length > 0);

    const coreList = $('core-list');
    coreList.replaceChildren(...coreContext.map((c) => el('li', '', String(c.content || ''))));
    $('core-summary').textContent = 'Core context (' + coreContext.length + ')';
    $('core-box').hidden = Boolean(loading || errorText || !coreContext.length);
    resizeSafe();
  }

  async function submitEdit(mem) {
    const id = String(mem.id || '');
    const content = editDraft.trim();
    if (!id || !content || editBusy) return;
    editBusy = true; delete editErrors[id]; render();
    try {
      const args = { content, kind: mem.kind || 'fact', category: mem.category || mem.kind || 'fact', supersedesId: id, idempotencyKey: 'widget-edit:' + id + ':' + Date.now() };
      if (mem.expectedVersion) args.expectedVersion = mem.expectedVersion;
      if (mem.slotKey) args.slotKey = mem.slotKey;
      const res = await bridge.callHostTool('memory_propose', args);
      if (bridge.isClosed()) return;
      if (res && res.isError) throw new Error(errText(res, 'Memory update was refused.'));
      const data = (res && res.structuredContent) || {};
      proposedLinks[id] = {
        label: data.memoryState === 'confirmed' ? 'Updated in Briand' : 'Sent to Briand for review',
        url: data.reviewUrl || data.citationUrl || mem.citationUrl || '',
      };
      editingId = ''; editDraft = '';
    } catch (_) {
      const sent = await bridge.sendHostFollowUp('Please update my Briand memory "' + String(mem.content || '').slice(0, 80) + '" to: ' + content);
      if (sent) { proposedLinks[id] = { label: 'Suggested in chat', url: mem.citationUrl || '' }; editingId = ''; editDraft = ''; }
      else editErrors[id] = 'Could not propose this change automatically. Open in Briand to edit.';
    } finally {
      editBusy = false; render();
    }
  }

  function applyResult(result) {
    if (!result) return;
    loading = false;
    if (result.isError) { errorText = errText(result, 'Could not recall memories.'); render(); return; }
    const data = result.structuredContent || {};
    errorText = '';
    memories = Array.isArray(data.memories) ? data.memories : [];
    coreContext = Array.isArray(data.coreContext) ? data.coreContext : [];
    conflicts = Array.isArray(data.conflicts) ? data.conflicts : [];
    hasConflict = Boolean(data.conflict && conflicts.length);
    profileName = data.profile && data.profile.displayName && !data.profile.isPlaceholderDisplayName ? String(data.profile.displayName) : '';
    mode = data.mode ? String(data.mode) : '';
    coverage = data.coverage ? String(data.coverage) : '';
    selectedKind = 'all';
    render();
  }`,
  bridgeOpts: `{
    name: 'briand-memory-card',
    version: '1.0.0',
    onToolResult: applyResult,
    onRender: render,
  }`,
});
