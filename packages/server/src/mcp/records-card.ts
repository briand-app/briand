/**
 * Interactive MCP Apps widget for `record_search` (`ui://briand/records-card-v1.html`).
 * Displays authorized Enbox collection records with client-side filtering, expandable
 * details, cursor-bound pagination (`Load more`), `access_needed` recovery, and `Open in Briand`.
 * Strictly self-contained (empty CSP) and textContent-only (zero innerHTML).
 */
import { renderMcpAppCard } from './mcp-app-shell.js';

export const RECORDS_CARD_HTML = renderMcpAppCard({
  title: 'Collection records',
  statusText: 'Searching records…',
  metaRow: true,
  bodyHtml: `  <div class="callout" id="access-box" hidden>
    <strong id="access-title">Collection access needed</strong>
    <span id="access-text"></span>
    <div class="actions"><button class="primary" type="button" id="access-btn">Allow in Briand</button></div>
  </div>
  <div class="filter-bar" id="filter-bar" hidden>
    <input id="filter-input" type="search" placeholder="Filter shown records…" aria-label="Filter shown records">
  </div>
  <ul class="items" id="items" hidden></ul>
  <p class="empty" id="empty" hidden>No matching records found.</p>
  <div class="actions" id="footer-actions" hidden>
    <button type="button" id="load-more" hidden>Load more</button>
    <span class="status" id="page-error" data-tone="bad" hidden></span>
  </div>`,
  scriptBody: `  const HIDDEN_KEYS = new Set(['id', 'recordId', 'contextId', 'parentContextId', 'tenantDid', 'moduleUri', 'modulePath', 'schemaVersion', 'logicalId', 'source', 'labels', 'alerts', 'conversationId', 'messageId']);
  const TITLE_KEYS = ['title', 'symbol', 'name', 'label', 'displayName', 'payee', 'service', 'merchant', 'category', 'headline', 'summary', 'description', 'content', 'text'];

  let savedInput = {}, records = [], expandedIds = new Set(), filterText = '', protocol = '', collectionLabel = '', coverage = '', totalCount = null, hasMore = false, nextCursor = '', accessNeeded = null, errorText = '', pageError = '', loading = true, loadingMore = false;

  const humanize = (key) => {
    const text = String(key || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
  };
  const labelFromProtocol = (uri) => {
    if (!uri) return 'Collection records';
    const last = String(uri).split('/').filter(Boolean).pop() || uri;
    return humanize(last.replace(/\\.v\\d+$/i, '').replace(/v\\d+$/i, ''));
  };
  const formatVal = (value) => {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (typeof value === 'number') return value.toLocaleString();
    if (typeof value === 'string') {
      if (/^\\d{4}-\\d{2}-\\d{2}(?:$|T)/.test(value)) return fmtDate(value, value.includes('T')) || value;
      return value;
    }
    if (Array.isArray(value)) return value.map(formatVal).filter(Boolean).join(', ');
    if (typeof value === 'object') {
      if ((typeof value.amount === 'string' || typeof value.amount === 'number') && typeof value.currency === 'string') {
        try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: value.currency }).format(Number(value.amount)); }
        catch (_) { return value.amount + ' ' + value.currency; }
      }
      if (typeof value.frequency === 'string') return humanize(value.frequency);
      if (typeof value.recordId === 'string') return 'Linked record';
      return Object.entries(value).filter(([k]) => !HIDDEN_KEYS.has(k)).slice(0, 3).map(([k, v]) => {
        const s = formatVal(v);
        return s ? humanize(k) + ': ' + s : '';
      }).filter(Boolean).join(' · ');
    }
    return '';
  };
  const titleOf = (rec) => {
    const data = rec && rec.data && typeof rec.data === 'object' ? rec.data : {};
    for (const key of TITLE_KEYS) {
      if (typeof data[key] === 'string' && data[key].trim()) return data[key].trim().split('\\n')[0].slice(0, 90);
    }
    return rec && rec.path ? humanize(String(rec.path).split('/').pop()) : 'Record';
  };
  const factsOf = (rec, title) => {
    const data = rec && rec.data && typeof rec.data === 'object' ? rec.data : {};
    const out = [];
    for (const [k, v] of Object.entries(data)) {
      if (HIDDEN_KEYS.has(k)) continue;
      const text = formatVal(v);
      if (text && text !== title) out.push({ key: k, label: humanize(k), text, raw: v });
    }
    return out;
  };
  const recKey = (rec, idx) => String((rec && rec.id) || idx);

  function render() {
    $('headline').textContent = collectionLabel || labelFromProtocol(protocol);
    const meta = $('meta-row');
    meta.replaceChildren();
    if (!accessNeeded && !loading && !errorText) {
      meta.append(chip(
        typeof totalCount === 'number' && totalCount > records.length
          ? 'Showing ' + records.length + ' of ' + totalCount
          : records.length + (records.length === 1 ? ' record' : ' records'),
      ));
      if (coverage === 'partial') meta.append(chip('Partial', 'warn'));
    }
    meta.hidden = !meta.children.length;

    setStatus(loading || Boolean(errorText), errorText || 'Searching records…', errorText ? 'bad' : '', loading && !errorText);

    $('access-box').hidden = !accessNeeded;
    if (accessNeeded) {
      $('access-title').textContent = 'Allow access to ' + (accessNeeded.label || labelFromProtocol(accessNeeded.protocol));
      $('access-text').textContent = accessNeeded.nextStep || 'Open Briand to let this tool read this collection.';
      $('access-btn').hidden = !safeUrl(accessNeeded.activityUrl);
    }

    $('filter-bar').hidden = accessNeeded || loading || records.length <= 3;
    const q = filterText.trim().toLowerCase();
    const visible = records.filter((rec) => {
      if (!q) return true;
      const t = titleOf(rec);
      return (t + ' ' + factsOf(rec, t).map((f) => f.label + ' ' + f.text).join(' ')).toLowerCase().includes(q);
    });

    const list = $('items');
    list.replaceChildren();
    if (!accessNeeded && !loading && !errorText) {
      for (const [idx, rec] of visible.entries()) {
        const id = recKey(rec, idx);
        const title = titleOf(rec);
        const allFacts = factsOf(rec, title);
        const isOpen = expandedIds.has(id);

        const toggle = el('button', 'row-title-btn', title);
        toggle.type = 'button';
        toggle.setAttribute('aria-expanded', String(isOpen));
        toggle.addEventListener('click', () => { isOpen ? expandedIds.delete(id) : expandedIds.add(id); render(); });
        const head = el('div', 'row-head', undefined, toggle);
        if (rec && rec.path && rec.path !== '*') head.append(chip(humanize(String(rec.path).split('/').pop())));
        const li = el('li', '', undefined, head);

        if (!isOpen) {
          const summaryFacts = allFacts.filter((f) => f.text.length <= 48).slice(0, 4);
          if (summaryFacts.length) li.append(el('div', 'row-facts', undefined, ...summaryFacts.map((f) => chip(f.text, '', f.label))));
        } else if (allFacts.length) {
          const dl = el('dl', 'row-details');
          for (const fact of allFacts) {
            const url = typeof fact.raw === 'string' ? safeUrl(fact.raw) : '';
            const dd = el('dd');
            if (url) {
              const a = el('a', '', fact.text);
              a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer';
              a.addEventListener('click', (ev) => { ev.preventDefault(); void bridge.openHostLink(url); });
              dd.append(a);
            } else {
              dd.textContent = fact.text;
            }
            dl.append(el('dt', '', fact.label), dd);
          }
          li.append(dl);
        }

        const citeUrl = rec ? safeUrl(rec.citationUrl) : '';
        if (citeUrl) li.append(el('div', 'row-actions', undefined, linkBtn('Open in Briand', () => { void bridge.openHostLink(citeUrl); })));
        list.append(li);
      }
    }
    list.hidden = !list.children.length;
    $('empty').hidden = Boolean(accessNeeded || loading || errorText || list.children.length > 0);
    const showMore = !accessNeeded && !loading && hasMore && Boolean(nextCursor);
    $('load-more').hidden = !showMore;
    $('load-more').disabled = loadingMore;
    $('load-more').textContent = loadingMore ? 'Loading…' : 'Load more';
    $('page-error').hidden = !pageError;
    $('page-error').textContent = pageError;
    $('footer-actions').hidden = !showMore && !pageError;
    resizeSafe();
  }

  function mergeRecords(incoming, append) {
    if (!append) return incoming.slice();
    const seen = new Set(records.map((r, i) => recKey(r, i)));
    const next = records.slice();
    for (const [idx, item] of incoming.entries()) {
      const k = recKey(item, records.length + idx);
      if (!seen.has(k)) { seen.add(k); next.push(item); }
    }
    return next;
  }

  function applyResult(result, append) {
    if (!result) return;
    loading = false;
    pageError = '';
    if (result.isError) {
      errorText = errText(result, 'Could not load records.');
      render();
      return;
    }
    const data = result.structuredContent || {};
    errorText = '';
    if (data.status === 'access_needed') {
      accessNeeded = data;
      protocol = data.protocol || protocol;
      collectionLabel = data.label || collectionLabel;
      records = []; hasMore = false; nextCursor = '';
      render();
      return;
    }
    accessNeeded = null;
    if (data.protocol) protocol = String(data.protocol);
    if (data.label) collectionLabel = String(data.label);
    if (data.coverage) coverage = String(data.coverage);
    if (typeof data.totalRecordsAtPath === 'number') totalCount = data.totalRecordsAtPath;
    const incoming = Array.isArray(data.records) ? data.records : data.record && typeof data.record === 'object' ? [data.record] : [];
    records = mergeRecords(incoming, append);
    if (!protocol && records[0] && records[0].protocol) protocol = String(records[0].protocol);
    hasMore = Boolean(data.hasMore && data.nextCursor);
    nextCursor = hasMore ? String(data.nextCursor) : '';
    render();
  }

  $('filter-input').addEventListener('input', (ev) => { filterText = ev.target.value || ''; render(); });
  $('access-btn').addEventListener('click', () => { if (accessNeeded && accessNeeded.activityUrl) void bridge.openHostLink(accessNeeded.activityUrl); });
  $('load-more').addEventListener('click', async () => {
    if (loadingMore || !hasMore || !nextCursor) return;
    loadingMore = true; pageError = ''; render();
    try {
      const nextArgs = Object.assign({}, savedInput, { cursor: nextCursor });
      if (protocol && !nextArgs.protocol) nextArgs.protocol = protocol;
      const res = await bridge.callHostTool('record_search', nextArgs);
      if (bridge.isClosed()) return;
      if (res && res.isError) pageError = errText(res, 'Could not load more records.');
      else applyResult(res, true);
    } catch (_) {
      pageError = 'Could not load more records. Try opening in Briand.';
    } finally {
      loadingMore = false; render();
    }
  });`,
  bridgeOpts: `{
    name: 'briand-records-card',
    version: '1.0.0',
    onToolInput(args) {
      if (args && typeof args === 'object') {
        savedInput = Object.assign({}, args);
        if (typeof args.protocol === 'string' && !protocol) protocol = args.protocol;
        render();
      }
    },
    onToolResult(res) { applyResult(res, false); },
    onRender: render,
  }`,
});
