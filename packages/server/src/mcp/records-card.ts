/**
 * Interactive MCP Apps widget for `record_search` (`ui://briand/records-card-v1.html`).
 * Displays authorized Enbox collection records with client-side filtering, expandable
 * details, cursor-bound pagination (`Load more`), `access_needed` recovery, and `Open in Briand`.
 * Strictly self-contained (empty CSP) and textContent-only (zero innerHTML).
 */
import { BRIAND_MARK_SVG } from './brand.js';
import { MCP_APP_BASE_CSS, MCP_APP_HOST_BRIDGE_JS } from './mcp-app-shell.js';

export const RECORDS_CARD_HTML = `<!doctype html>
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
      <h1 id="headline">Collection records</h1>
      <div class="meta-row" id="meta-row" hidden></div>
    </div>
  </header>
  <p class="status" id="status"><span class="dot"></span><span id="status-text">Searching records…</span></p>
  <div class="callout" id="access-box" hidden>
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
  </div>
</main>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const HIDDEN_KEYS = new Set(['id', 'recordId', 'contextId', 'parentContextId', 'tenantDid', 'moduleUri', 'modulePath', 'schemaVersion', 'logicalId', 'source', 'labels', 'alerts', 'conversationId', 'messageId']);
  const TITLE_KEYS = ['title', 'symbol', 'name', 'label', 'displayName', 'payee', 'service', 'merchant', 'category', 'headline', 'summary', 'description', 'content', 'text'];

  let savedInput = {};
  let records = [];
  let expandedIds = new Set();
  let filterText = '';
  let protocol = '';
  let collectionLabel = '';
  let coverage = '';
  let totalCount = null;
  let hasMore = false;
  let nextCursor = '';
  let accessNeeded = null;
  let errorText = '';
  let pageError = '';
  let loading = true;
  let loadingMore = false;

  const humanize = (key) => {
    const text = String(key || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
  };
  const labelFromProtocol = (uri) => {
    if (!uri) return 'Collection records';
    try {
      const last = String(uri).split('/').filter(Boolean).pop() || uri;
      return humanize(last.replace(/\\.v\\d+$/i, '').replace(/v\\d+$/i, ''));
    } catch (_) {
      return 'Collection records';
    }
  };
  const formatVal = (value) => {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (typeof value === 'number') return value.toLocaleString();
    if (typeof value === 'string') {
      if (/^\\d{4}-\\d{2}-\\d{2}(?:$|T)/.test(value)) {
        const day = /^(\\d{4})-(\\d{2})-(\\d{2})$/.exec(value);
        const dt = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(value);
        if (!Number.isNaN(dt.getTime())) {
          return day
            ? dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
            : dt.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
        }
      }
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
      const parts = Object.entries(value).filter(([k]) => !HIDDEN_KEYS.has(k)).slice(0, 3).map(([k, v]) => {
        const s = formatVal(v);
        return s ? humanize(k) + ': ' + s : '';
      }).filter(Boolean);
      return parts.join(' · ');
    }
    return '';
  };
  const titleOf = (rec) => {
    const data = rec && rec.data && typeof rec.data === 'object' ? rec.data : {};
    for (const key of TITLE_KEYS) {
      if (typeof data[key] === 'string' && data[key].trim()) return data[key].trim().split('\\n')[0].slice(0, 90);
    }
    if (rec && rec.path) return humanize(String(rec.path).split('/').pop());
    return 'Record';
  };
  const factsOf = (rec, title) => {
    const data = rec && rec.data && typeof rec.data === 'object' ? rec.data : {};
    const out = [];
    for (const [k, v] of Object.entries(data)) {
      if (HIDDEN_KEYS.has(k)) continue;
      const text = formatVal(v);
      if (!text || text === title) continue;
      out.push({ key: k, label: humanize(k), text, raw: v });
    }
    return out;
  };
  let bridge = null;
  const resizeSafe = () => { if (bridge) bridge.resize(); };
  const safeUrl = (u) => bridge ? bridge.safeUrl(u) : '';

  const recKey = (rec, idx) => String((rec && rec.id) || idx);
  function render() {
    $('headline').textContent = collectionLabel || labelFromProtocol(protocol);
    const meta = $('meta-row');
    meta.replaceChildren();
    if (!accessNeeded && !loading && !errorText) {
      const countChip = document.createElement('span');
      countChip.className = 'chip';
      countChip.textContent = typeof totalCount === 'number' && totalCount > records.length
        ? 'Showing ' + records.length + ' of ' + totalCount
        : records.length + (records.length === 1 ? ' record' : ' records');
      meta.append(countChip);
      if (coverage === 'partial') {
        const pChip = document.createElement('span');
        pChip.className = 'chip warn';
        pChip.textContent = 'Partial';
        meta.append(pChip);
      }
    }
    meta.hidden = !meta.children.length;

    const showStatus = loading || Boolean(errorText);
    $('status').hidden = !showStatus;
    if (showStatus) {
      $('status').dataset.tone = errorText ? 'bad' : '';
      $('status').dataset.busy = String(loading && !errorText);
      $('status-text').textContent = errorText || 'Searching records…';
    }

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
      const hay = (t + ' ' + factsOf(rec, t).map((f) => f.label + ' ' + f.text).join(' ')).toLowerCase();
      return hay.includes(q);
    });

    const list = $('items');
    list.replaceChildren();
    if (!accessNeeded && !loading && !errorText) {
      for (const [idx, rec] of visible.entries()) {
        const id = recKey(rec, idx);
        const title = titleOf(rec);
        const allFacts = factsOf(rec, title);
        const summaryFacts = allFacts.filter((f) => f.text.length <= 48).slice(0, 4);
        const isOpen = expandedIds.has(id);

        const li = document.createElement('li');
        const head = document.createElement('div');
        head.className = 'row-head';
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'row-title-btn';
        toggle.setAttribute('aria-expanded', String(isOpen));
        toggle.textContent = title;
        toggle.addEventListener('click', () => {
          if (expandedIds.has(id)) expandedIds.delete(id);
          else expandedIds.add(id);
          render();
        });
        head.append(toggle);
        if (rec && rec.path && rec.path !== '*') {
          const p = document.createElement('span');
          p.className = 'chip';
          p.textContent = humanize(String(rec.path).split('/').pop());
          head.append(p);
        }
        li.append(head);

        if (!isOpen && summaryFacts.length) {
          const factsDiv = document.createElement('div');
          factsDiv.className = 'row-facts';
          for (const fact of summaryFacts) {
            const chip = document.createElement('span');
            chip.className = 'chip';
            chip.textContent = fact.text;
            chip.title = fact.label;
            factsDiv.append(chip);
          }
          li.append(factsDiv);
        }

        if (isOpen && allFacts.length) {
          const dl = document.createElement('dl');
          dl.className = 'row-details';
          for (const fact of allFacts) {
            const dt = document.createElement('dt');
            dt.textContent = fact.label;
            const dd = document.createElement('dd');
            const url = typeof fact.raw === 'string' ? safeUrl(fact.raw) : '';
            if (url) {
              const a = document.createElement('a');
              a.href = url;
              a.textContent = fact.text;
              a.target = '_blank';
              a.rel = 'noopener noreferrer';
              a.addEventListener('click', (ev) => {
                ev.preventDefault();
                void bridge.openHostLink(url);
              });
              dd.append(a);
            } else {
              dd.textContent = fact.text;
            }
            dl.append(dt, dd);
          }
          li.append(dl);
        }

        const citeUrl = rec ? safeUrl(rec.citationUrl) : '';
        if (citeUrl) {
          const actions = document.createElement('div');
          actions.className = 'row-actions';
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'link-btn';
          openBtn.textContent = 'Open in Briand';
          openBtn.addEventListener('click', () => { void bridge.openHostLink(citeUrl); });
          actions.append(openBtn);
          li.append(actions);
        }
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
      if (seen.has(k)) continue;
      seen.add(k);
      next.push(item);
    }
    return next;
  }

  function applyResult(result, append) {
    if (!result) return;
    loading = false;
    pageError = '';
    if (result.isError) {
      errorText = (result.content && result.content[0] && result.content[0].text) || 'Could not load records.';
      render();
      return;
    }
    const data = result.structuredContent || {};
    errorText = '';
    if (data.status === 'access_needed') {
      accessNeeded = data;
      protocol = data.protocol || protocol;
      collectionLabel = data.label || collectionLabel;
      records = [];
      hasMore = false;
      nextCursor = '';
      render();
      return;
    }
    accessNeeded = null;
    if (data.protocol) protocol = String(data.protocol);
    if (data.label) collectionLabel = String(data.label);
    if (data.coverage) coverage = String(data.coverage);
    if (typeof data.totalRecordsAtPath === 'number') totalCount = data.totalRecordsAtPath;
    const incoming = Array.isArray(data.records)
      ? data.records
      : data.record && typeof data.record === 'object'
        ? [data.record]
        : [];
    records = mergeRecords(incoming, append);
    if (!protocol && records[0] && records[0].protocol) protocol = String(records[0].protocol);
    hasMore = Boolean(data.hasMore && data.nextCursor);
    nextCursor = hasMore ? String(data.nextCursor) : '';
    render();
  }

  $('filter-input').addEventListener('input', (ev) => {
    filterText = ev.target.value || '';
    render();
  });
  $('access-btn').addEventListener('click', () => {
    if (accessNeeded && accessNeeded.activityUrl) void bridge.openHostLink(accessNeeded.activityUrl);
  });
  $('load-more').addEventListener('click', async () => {
    if (loadingMore || !hasMore || !nextCursor) return;
    loadingMore = true;
    pageError = '';
    render();
    try {
      const nextArgs = Object.assign({}, savedInput, { cursor: nextCursor });
      if (protocol && !nextArgs.protocol) nextArgs.protocol = protocol;
      const res = await bridge.callHostTool('record_search', nextArgs);
      if (bridge.isClosed()) return;
      if (res && res.isError) {
        pageError = (res.content && res.content[0] && res.content[0].text) || 'Could not load more records.';
      } else {
        applyResult(res, true);
      }
    } catch (_) {
      pageError = 'Could not load more records. Try opening in Briand.';
    } finally {
      loadingMore = false;
      render();
    }
  });

  ${MCP_APP_HOST_BRIDGE_JS}
  bridge = createBriandBridge({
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
  });
})();
</script>
</body>
</html>
`;
