import type { ConnectorMemoryScope } from '@briand/shared/capability-contract';
import { DEFAULT_CONSENT_OAUTH_SCOPES, OAUTH_SUPPORTED_SCOPES } from '../wallet-oauth/connect-controller.js';
import { BRIAND_MARK_SVG } from './brand.js';

export const READ_ONLY_CONSENT_OAUTH_SCOPES = ['memory:read', 'module:read', 'offline_access'] as const;

export const OAUTH_SCOPE_LABELS: Record<string, string> = {
  'memory:read': 'Read your memories',
  'memory:propose': 'Suggest new memories for review',
  'conversation:sync': 'Sync chats to Briand',
  'session:read': 'Search your chat history',
  'module:read': 'Read approved collections',
  'module:prepare': 'Prepare saves for your approval',
  'apps:manage': 'Build private personal apps',
  'apps:publish': 'Publish personal apps to the web',
  offline_access: 'Keep connected (refresh access)',
};

const CORE_CONSENT_SCOPES = [
  'memory:read',
  'memory:propose',
  'module:read',
  'module:prepare',
  'apps:manage',
  'offline_access',
] as const;

const OPTIONAL_CONSENT_SCOPES = ['session:read', 'conversation:sync', 'apps:publish'] as const;

const SCOPE_HINTS: Record<string, string> = {
  'memory:read': 'Uses facts and preferences you choose below',
  'memory:propose': 'Drafts wait for your approval in Briand',
  'module:read': 'Only collections you explicitly approve',
  'module:prepare': 'Every change waits for your approval first',
  'apps:manage': 'Creates private previews only',
  offline_access: 'Stays linked without re-signing in each hour',
  'session:read': 'Lets this app search past synced Briand chats',
  'conversation:sync': 'Lets this app copy chats you choose into Briand',
  'apps:publish': 'Publishes apps to a public web link',
};

export const OAUTH_MEMORY_KIND_LABELS: ReadonlyArray<{
  kind: ConnectorMemoryScope;
  label: string;
  defaultChecked: boolean;
}> = [
  { kind: 'fact', label: 'Facts & profile', defaultChecked: true },
  { kind: 'preference', label: 'Preferences', defaultChecked: true },
  { kind: 'decision', label: 'Decisions', defaultChecked: true },
  { kind: 'constraint', label: 'Rules & boundaries', defaultChecked: true },
  { kind: 'session', label: 'Chat & session history', defaultChecked: false },
];

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Escapes values embedded inside an inline <script> tag so untrusted strings can never break out via `</script>`. */
function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function formatOAuthScopeLabel(scope: string): string {
  return OAUTH_SCOPE_LABELS[scope] ?? scope;
}

export function formatRedirectHost(redirectUri?: string): string | undefined {
  if (!redirectUri) return undefined;
  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.host;
    }
    return parsed.host ? `${parsed.protocol}//${parsed.host}` : parsed.protocol;
  } catch {
    return undefined;
  }
}

export function buildUpgradePrefillScopes(
  existingScopes: readonly string[],
  requestedScopes: readonly string[],
): string[] {
  const set = new Set<string>([...existingScopes, ...requestedScopes]);
  if (set.has('apps:publish')) set.add('apps:manage');
  return [...set];
}

function sameScopeSet(a: Iterable<string>, b: readonly string[]): boolean {
  const setA = new Set(a);
  if (setA.size !== b.length) return false;
  return b.every(scope => setA.has(scope));
}

function detectAccessMode(scopes: Iterable<string>): 'recommended' | 'readonly' | 'custom' {
  if (sameScopeSet(scopes, DEFAULT_CONSENT_OAUTH_SCOPES)) return 'recommended';
  if (sameScopeSet(scopes, READ_ONLY_CONSENT_OAUTH_SCOPES)) return 'readonly';
  return 'custom';
}

function accessModeLabel(mode: 'recommended' | 'readonly' | 'custom'): string {
  if (mode === 'recommended') return 'Recommended';
  if (mode === 'readonly') return 'Read only';
  return 'Custom';
}

interface SummaryItem {
  title: string;
  detail: string;
  tone?: 'warn';
}

function buildAccessSummaryItems(scopes: Iterable<string>): SummaryItem[] {
  const set = new Set(scopes);
  const items: SummaryItem[] = [];
  const dataCount = [...set].filter(s => s !== 'offline_access').length;
  if (dataCount === 0) {
    return [
      {
        title: 'No permissions selected yet',
        detail: 'Open Customize permissions below and pick at least one item.',
        tone: 'warn',
      },
    ];
  }
  items.push({ title: 'Profile', detail: 'Read your Enbox identity profile (name, bio, links — read-only).' });
  if (set.has('memory:read') && set.has('memory:propose')) {
    items.push({ title: 'Memories', detail: 'Read your memories and suggest new ones for review.' });
  } else if (set.has('memory:read')) {
    items.push({ title: 'Memories', detail: 'Read your saved memories only.' });
  } else if (set.has('memory:propose')) {
    items.push({ title: 'Memories', detail: 'Suggest new memories for your review (cannot read existing ones).' });
  }
  if (set.has('module:read') && set.has('module:prepare')) {
    items.push({ title: 'Collections', detail: 'Read collections you approve and prepare saves for your approval.' });
  } else if (set.has('module:read')) {
    items.push({ title: 'Collections', detail: 'Read collections you approve — nothing is changed.' });
  } else if (set.has('module:prepare')) {
    items.push({ title: 'Collections', detail: 'Prepare saves for your approval in Briand.' });
  }
  if (set.has('apps:publish')) {
    items.push({ title: 'Personal apps', detail: 'Build private apps and publish them to public web links.' });
  } else if (set.has('apps:manage')) {
    items.push({ title: 'Personal apps', detail: 'Build private previews (never published without your approval).' });
  }
  if (set.has('session:read') && set.has('conversation:sync')) {
    items.push({ title: 'Chat history', detail: 'Search past synced chats and copy chats you choose into Briand.' });
  } else if (set.has('session:read')) {
    items.push({ title: 'Chat history', detail: 'Search past chats synced to Briand.' });
  } else if (set.has('conversation:sync')) {
    items.push({ title: 'Chat history', detail: 'Copy chats you choose into Briand.' });
  }
  if (set.has('offline_access')) {
    items.push({ title: 'Stay connected', detail: 'Keep access refreshed until you disconnect in Briand.' });
  }
  return items;
}

function renderSummaryListItems(items: readonly SummaryItem[]): string {
  return items
    .map(
      item =>
        `<li class="summary-item${item.tone === 'warn' ? ' is-warn' : ''}"><span class="summary-dot" aria-hidden="true"></span><div><strong>${escapeHtml(item.title)}:</strong> ${escapeHtml(item.detail)}</div></li>`,
    )
    .join('');
}

function renderScopeCheckboxes(params: {
  scopes: readonly string[];
  checkedSet: ReadonlySet<string>;
  requestedSet: ReadonlySet<string>;
  existingSet: ReadonlySet<string>;
  isUpgrade: boolean;
}): string {
  return params.scopes
    .filter(scope => (OAUTH_SUPPORTED_SCOPES as readonly string[]).includes(scope))
    .map(scope => {
      const checked = params.checkedSet.has(scope);
      let tagHtml = '';
      if (params.isUpgrade && params.existingSet.has(scope)) {
        tagHtml = ' <span class="opt-tag">allowed</span>';
      } else if (params.requestedSet.has(scope) && (params.isUpgrade || scope !== 'memory:read')) {
        tagHtml = ` <span class="opt-tag">${params.isUpgrade ? 'new · requested' : 'requested'}</span>`;
      }
      const hint = SCOPE_HINTS[scope];
      return `<label class="consent-row"><input type="checkbox" name="approved_scopes" value="${escapeHtml(scope)}" ${checked ? 'checked' : ''} /><span class="consent-copy"><span class="consent-label">${escapeHtml(formatOAuthScopeLabel(scope))}${tagHtml}</span>${hint ? `<span class="consent-hint">${escapeHtml(hint)}</span>` : ''}</span></label>`;
    })
    .join('');
}

const SHARED_STYLES = `
  :root {
    --ink: #17182b; --ink-2: #474a60; --ink-3: #6c7087; --indigo: #2f4bf0; --indigo-hi: #4b66ff;
    --indigo-soft: #eef1ff; --link: #243fd6; --amber: #ffb627; --line: #ece5d8; --line-strong: #d8cebc;
    --paper: #fbf8f2; --card: #ffffff; --panel: #faf7f0; --panel-2: #f4efe4;
    --badge-v-bg: #e6ebff; --badge-v-ink: #243fd6; --badge-u-bg: #f3ede2; --badge-u-ink: #474a60;
    --pill-bg: #fff2d6; --pill-ink: #7d4505; --ok-bg: #dcf3e7; --ok-ink: #0f5c41;
    --err-bg: #fdeeea; --err-line: #f3cfc5; --err-ink: #94321d;
    --shadow: 0 1px 2px rgba(23,24,43,.04), 0 18px 46px -22px rgba(23,24,43,.22);
    --radius: 20px;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --ink: #f4f0e7; --ink-2: #c9cadc; --ink-3: #9ba0ba; --indigo: #3955f2; --indigo-hi: #556eff;
      --indigo-soft: #222952; --link: #a3b4ff; --amber: #ffb627; --line: #2c304a; --line-strong: #3f4466;
      --paper: #121322; --card: #1b1d31; --panel: #21243b; --panel-2: #282c47;
      --badge-v-bg: #252d61; --badge-v-ink: #c6d0ff; --badge-u-bg: #262943; --badge-u-ink: #c9cadc;
      --pill-bg: #3b2e13; --pill-ink: #ffd278; --ok-bg: #14382b; --ok-ink: #8ce5bc;
      --err-bg: #3b1c17; --err-line: #6d3127; --err-ink: #ffb5a6;
      --shadow: 0 2px 4px rgba(0,0,0,.25), 0 22px 52px -24px rgba(0,0,0,.6);
    }
  }
  * { box-sizing: border-box; }
  body {
    font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
    background: var(--paper); color: var(--ink);
    margin: 0; padding: 2.25rem 1rem 2.75rem; line-height: 1.45;
  }
  main {
    max-width: 510px; margin: 0 auto; background: var(--card);
    border: 1px solid var(--line); border-radius: var(--radius);
    padding: 1.75rem 1.65rem 1.5rem; box-shadow: var(--shadow);
  }
  .brand { display: flex; align-items: center; gap: .62rem; margin-bottom: 1.15rem; }
  .brand svg { width: 42px; height: 42px; flex-shrink: 0; }
  .brand-name { font-family: Georgia, 'Times New Roman', serif; font-weight: 700; font-size: 1.35rem; letter-spacing: -.02em; color: var(--ink); }
  .brand-name span { color: var(--amber); }
  h1 {
    font-family: Georgia, 'Times New Roman', serif; font-size: 1.55rem; line-height: 1.2;
    letter-spacing: -.015em; margin: 0 0 .5rem; overflow-wrap: anywhere;
  }
  .subtitle { font-size: .92rem; color: var(--ink-2); margin: 0 0 .9rem; }
  .trust-row {
    display: flex; flex-wrap: wrap; align-items: center; gap: .45rem .65rem;
    margin: 0 0 1rem; font-size: .82rem; color: var(--ink-2); overflow-wrap: anywhere;
  }
  .badge {
    display: inline-flex; align-items: center; font-size: .76rem; font-weight: 650;
    padding: .22rem .65rem; border-radius: 999px; white-space: nowrap;
  }
  .verified { background: var(--badge-v-bg); color: var(--badge-v-ink); }
  .unverified { background: var(--badge-u-bg); color: var(--badge-u-ink); }
  .redirect-info { color: var(--ink-2); font-size: .82rem; overflow-wrap: anywhere; }
  .warn {
    background: var(--pill-bg); color: var(--pill-ink); border: 1px solid var(--line-strong);
    padding: .68rem .85rem; border-radius: 12px; margin: 0 0 .95rem; font-size: .84rem;
  }
  .err {
    background: var(--err-bg); color: var(--err-ink); border: 1px solid var(--err-line);
    padding: .7rem .9rem; border-radius: 12px; margin: 0 0 .95rem; font-size: .89rem;
  }
  .ok-pill {
    display: inline-flex; align-items: center; gap: .38rem; font-size: .82rem; font-weight: 650;
    padding: .34rem .75rem; border-radius: 999px; background: var(--ok-bg); color: var(--ok-ink);
  }
  .status-pill {
    display: inline-flex; align-items: center; gap: .45rem; font-size: .82rem; font-weight: 600;
    padding: .36rem .78rem; border-radius: 999px; background: var(--pill-bg); color: var(--pill-ink);
    margin-top: .75rem;
  }
  .status-pill::before { content: ''; width: .45rem; height: .45rem; border-radius: 50%; background: var(--amber); flex-shrink: 0; }
  .status-pill.is-approved { background: var(--ok-bg); color: var(--ok-ink); margin-top: 0; }
  .status-pill.is-approved::before { display: none; }
  .status-pill.is-denied { background: var(--err-bg); color: var(--err-ink); }
  .status-pill.is-denied::before { display: none; }
  .summary-card {
    background: var(--panel); border: 1px solid var(--line); border-radius: 15px;
    padding: 1rem 1.05rem; margin: 0 0 .95rem;
  }
  .summary-head {
    display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .4rem .5rem;
    margin-bottom: .65rem;
  }
  .summary-title { font-size: .79rem; font-weight: 700; text-transform: uppercase; letter-spacing: .035em; color: var(--ink-3); }
  .mode-badge {
    font-size: .74rem; font-weight: 650; padding: .16rem .58rem; border-radius: 999px;
    background: var(--indigo-soft); color: var(--badge-v-ink); white-space: nowrap; flex-shrink: 0;
  }
  .preset-bar {
    display: grid; grid-template-columns: 1fr 1fr; gap: .38rem;
    background: var(--panel-2); border-radius: 11px; padding: .26rem; margin: 0 0 .8rem;
  }
  .preset-btn {
    border: 0; border-radius: 8px; padding: .48rem .65rem; font: inherit; font-size: .84rem;
    font-weight: 600; color: var(--ink-2); background: transparent; cursor: pointer;
    transition: background .14s ease, color .14s ease, box-shadow .14s ease;
  }
  .preset-btn[aria-pressed="true"] {
    background: var(--card); color: var(--ink);
    box-shadow: 0 1px 2px rgba(23,24,43,.08);
  }
  .preset-btn:hover:not([aria-pressed="true"]) { color: var(--ink); }
  .summary-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: .5rem; }
  .summary-item { display: flex; align-items: flex-start; gap: .55rem; font-size: .88rem; color: var(--ink-2); }
  .summary-item strong { color: var(--ink); font-weight: 650; }
  .summary-dot {
    width: .42rem; height: .42rem; border-radius: 50%; background: var(--indigo);
    margin-top: .44rem; flex-shrink: 0;
  }
  .summary-item.is-warn .summary-dot { background: var(--err-ink); }
  .summary-item.is-warn { color: var(--err-ink); }
  .summary-note { margin: .7rem 0 0; font-size: .8rem; color: var(--ink-3); }
  .pill-group { display: flex; flex-wrap: wrap; gap: .38rem; margin-top: .32rem; }
  .change-row + .change-row { margin-top: .7rem; }
  .change-label { font-size: .78rem; font-weight: 700; color: var(--ink-3); text-transform: uppercase; letter-spacing: .04em; }
  .change-pill {
    display: inline-flex; align-items: center; font-size: .8rem; font-weight: 600;
    padding: .2rem .6rem; border-radius: 999px; background: var(--badge-u-bg); color: var(--ink-2);
  }
  .change-pill.is-new { background: var(--indigo-soft); color: var(--badge-v-ink); }
  .advanced-box {
    border: 1px solid var(--line); border-radius: 13px; background: var(--card);
    margin: .75rem 0 0; overflow: hidden;
  }
  .advanced-box > summary {
    list-style: none; cursor: pointer; display: flex; align-items: center; justify-content: space-between;
    padding: .68rem .9rem; font-size: .85rem; font-weight: 650; color: var(--ink-2); user-select: none;
  }
  .advanced-box > summary::-webkit-details-marker { display: none; }
  .advanced-box > summary::after {
    content: ''; flex-shrink: 0; width: .45rem; height: .45rem; margin-left: .6rem;
    border-right: 1.8px solid currentColor; border-bottom: 1.8px solid currentColor;
    transform: translateY(-2px) rotate(45deg); transition: transform .15s ease;
  }
  .advanced-box[open] > summary { border-bottom: 1px solid var(--line); color: var(--ink); }
  .advanced-box[open] > summary::after { transform: translateY(2px) rotate(-135deg); }
  .advanced-body { padding: .85rem .9rem .95rem; }
  .consent-heading {
    font-size: .74rem; font-weight: 700; text-transform: uppercase; letter-spacing: .045em;
    color: var(--ink-3); margin: .85rem 0 .4rem;
  }
  .consent-heading:first-child { margin-top: 0; }
  .consent-group { display: flex; flex-direction: column; gap: .55rem; }
  .consent-row { display: flex; align-items: flex-start; gap: .55rem; font-size: .86rem; color: var(--ink); cursor: pointer; }
  .consent-row input[type="checkbox"] { margin: .15rem 0 0; width: 1rem; height: 1rem; accent-color: var(--indigo); flex-shrink: 0; }
  .consent-copy { display: flex; flex-direction: column; gap: .12rem; min-width: 0; }
  .consent-label { display: flex; flex-wrap: wrap; align-items: center; gap: .25rem .38rem; font-weight: 550; line-height: 1.3; }
  .consent-hint { font-size: .77rem; color: var(--ink-3); line-height: 1.35; }
  .opt-tag {
    display: inline-flex; align-items: center; font-size: .69rem; font-weight: 650;
    color: var(--ink-3); background: var(--badge-u-bg);
    padding: .08rem .44rem; border-radius: 999px; white-space: nowrap;
  }
  .action-card {
    background: var(--panel); border: 1px solid var(--line-strong); border-radius: 15px;
    padding: 1.1rem 1.05rem; margin: 1rem 0 .85rem; text-align: center;
  }
  .steps {
    display: flex; align-items: center; justify-content: center; gap: .5rem;
    font-size: .76rem; font-weight: 650; color: var(--ink-3); margin: 0 0 .85rem;
  }
  .step-chip { display: inline-flex; align-items: center; gap: .32rem; }
  .step-chip.is-active { color: var(--ink); }
  .step-num {
    display: inline-grid; place-items: center; width: 1.25rem; height: 1.25rem;
    border-radius: 50%; background: var(--panel-2); color: var(--ink-2); font-size: .72rem;
  }
  .step-chip.is-active .step-num { background: var(--indigo); color: #fff; }
  .step-sep { opacity: .45; }
  .action-text { margin: 0 0 .9rem; font-size: .9rem; color: var(--ink-2); }
  .action-text-after-pill { margin-top: .7rem; }
  .action-text-last { margin-bottom: 0; }
  .terminal-pill { margin-top: 0; }
  .symbol-grid {
    display: grid; grid-template-columns: repeat(3, 1fr); gap: .55rem;
    list-style: none; padding: 0; margin: 0 0 .35rem;
  }
  .symbol-card {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: .28rem; padding: .78rem .4rem; border-radius: 12px;
    background: var(--card); border: 1px solid var(--line-strong);
  }
  .symbol-emoji { font-size: 1.85rem; line-height: 1.05; }
  .symbol-label { font-size: .8rem; font-weight: 650; color: var(--ink); }
  .btn {
    display: inline-flex; align-items: center; justify-content: center;
    background: linear-gradient(180deg, var(--indigo-hi), var(--indigo)); color: #fff;
    text-decoration: none; border: 0; border-radius: 12px; padding: .78rem 1.25rem;
    font: inherit; font-weight: 650; font-size: .96rem; cursor: pointer;
    box-shadow: inset 0 1px 0 rgba(255,255,255,.18), 0 2px 6px -1px rgba(47,75,240,.32);
    transition: filter .14s ease;
  }
  .btn-full { width: 100%; }
  .btn:hover:not(:disabled) { filter: brightness(1.06); }
  .btn:disabled { opacity: .65; cursor: default; }
  .btn-row { display: flex; flex-wrap: wrap; gap: .55rem; align-items: center; margin-top: 1rem; }
  .btn-row .btn { flex: 1 1 190px; }
  .btn-secondary {
    display: inline-flex; align-items: center; justify-content: center;
    background: var(--card); color: var(--ink); border: 1px solid var(--line-strong);
    border-radius: 12px; padding: .74rem 1rem; font: inherit; font-weight: 600;
    font-size: .88rem; cursor: pointer; text-decoration: none;
  }
  .btn-secondary:hover:not(:disabled) { background: var(--panel); }
  .utility-row {
    margin: .75rem 0 0; font-size: .81rem; color: var(--ink-3);
    display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: .25rem .4rem;
  }
  .link-btn {
    border: 0; background: transparent; padding: 0; font: inherit; font-size: inherit;
    font-weight: 600; color: var(--link); cursor: pointer; text-decoration: underline;
    text-underline-offset: 2px;
  }
  .fine-print { font-size: .78rem; color: var(--ink-3); margin: .85rem 0 0; text-align: center; line-height: 1.5; }
  button:focus-visible, a:focus-visible, summary:focus-visible, input:focus-visible {
    outline: 2px solid var(--indigo); outline-offset: 2px;
  }
  [hidden] { display: none !important; }
  .action-card[data-stage="open"] .stage-popup,
  .action-card[data-stage="open"] .stage-symbols,
  .action-card[data-stage="open"] .stage-verified,
  .action-card[data-stage="open"] .stage-terminal { display: none; }
  .action-card[data-stage="popup"] .stage-open,
  .action-card[data-stage="popup"] .stage-symbols,
  .action-card[data-stage="popup"] .stage-verified,
  .action-card[data-stage="popup"] .stage-terminal { display: none; }
  .action-card[data-stage="symbols"] .stage-open,
  .action-card[data-stage="symbols"] .stage-popup,
  .action-card[data-stage="symbols"] .stage-verified,
  .action-card[data-stage="symbols"] .stage-terminal { display: none; }
  .action-card[data-stage="verified"] .stage-open,
  .action-card[data-stage="verified"] .stage-popup,
  .action-card[data-stage="verified"] .stage-symbols,
  .action-card[data-stage="verified"] .stage-terminal { display: none; }
  .action-card[data-stage="terminal"] .stage-open,
  .action-card[data-stage="terminal"] .stage-popup,
  .action-card[data-stage="terminal"] .stage-symbols,
  .action-card[data-stage="terminal"] .stage-verified { display: none; }
  .inline-note {
    margin: .72rem 0 0; font-size: .82rem; color: var(--pill-ink); background: var(--pill-bg);
    border: 1px solid var(--line-strong); border-radius: 10px; padding: .5rem .72rem;
  }
  @media (max-width: 440px) {
    body { padding: 1rem .75rem 2rem; }
    main { padding: 1.35rem 1.15rem 1.25rem; border-radius: 16px; }
    h1 { font-size: 1.38rem; }
    .btn-row .btn, .btn-row .btn-secondary { width: 100%; }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { transition: none !important; animation: none !important; }
  }
`;

export function renderOAuthErrorHtml(params: { title: string; message: string }): string {
  const safeTitle = escapeHtml(params.title);
  const safeMessage = escapeHtml(params.message);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>${safeTitle} — Briand</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main role="alert">
    <div class="brand">${BRIAND_MARK_SVG}<span class="brand-name">Briand<span>.</span></span></div>
    <h1>${safeTitle}</h1>
    <div class="err">${safeMessage}</div>
    <p class="fine-print">You can close this tab and start connecting again from your AI tool.</p>
  </main>
</body>
</html>`;
}

export function renderOAuthUpgradeConfirmHtml(params: {
  transactionId: string;
  displayName: string;
  verifiedOrigin?: string;
  redirectUri?: string;
  allLoopbackRedirects?: boolean;
  confirmToken: string;
  existingScopes: string[];
  requestedScopes: string[];
  selectedScopes?: string[];
  existingMemoryScopes: ConnectorMemoryScope[];
  selectedMemoryScopes?: ConnectorMemoryScope[];
  errorMessage?: string;
}): string {
  const safeName = escapeHtml(params.displayName);
  const safeTx = escapeHtml(params.transactionId);
  const safeToken = escapeHtml(params.confirmToken);
  const safeOrigin = params.verifiedOrigin ? escapeHtml(params.verifiedOrigin) : '';
  const redirectHost = formatRedirectHost(params.redirectUri);
  const safeRedirectHost = redirectHost ? escapeHtml(redirectHost) : '';
  const safeErr = params.errorMessage ? escapeHtml(params.errorMessage) : '';
  const existingScopeSet = new Set(params.existingScopes);
  const requestedScopeSet = new Set(params.requestedScopes);
  const checkedScopeSet = new Set(
    params.selectedScopes ?? buildUpgradePrefillScopes(params.existingScopes, params.requestedScopes),
  );
  const addedScopes = [...checkedScopeSet].filter(scope => !existingScopeSet.has(scope));
  const coreScopesHtml = renderScopeCheckboxes({
    scopes: CORE_CONSENT_SCOPES,
    checkedSet: checkedScopeSet,
    requestedSet: requestedScopeSet,
    existingSet: existingScopeSet,
    isUpgrade: true,
  });
  const optionalScopesHtml = renderScopeCheckboxes({
    scopes: OPTIONAL_CONSENT_SCOPES,
    checkedSet: checkedScopeSet,
    requestedSet: requestedScopeSet,
    existingSet: existingScopeSet,
    isUpgrade: true,
  });
  const memSource = params.selectedMemoryScopes ?? params.existingMemoryScopes;
  const memSet = new Set<string>(memSource);
  const memoryKindOptionsHtml = OAUTH_MEMORY_KIND_LABELS.map(item => {
    const checked = memSet.has('*') || memSet.has(item.kind);
    return `<label class="consent-row"><input type="checkbox" name="allowed_memory_scopes" value="${escapeHtml(item.kind)}" ${checked ? 'checked' : ''} /><span class="consent-copy"><span class="consent-label">${escapeHtml(item.label)}</span></span></label>`;
  }).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>Confirm updated access for ${safeName}</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main>
    <div class="brand">${BRIAND_MARK_SVG}<span class="brand-name">Briand<span>.</span></span></div>
    <h1>Update ${safeName} access</h1>
    <div class="trust-row">
      <span class="ok-pill">✓ Wallet verified</span>
      ${safeOrigin ? `<span class="badge verified">Verified domain: ${safeOrigin}</span>` : `<span class="badge unverified">Unverified app</span>`}
      ${safeRedirectHost ? `<span class="redirect-info">Redirects to <strong>${safeRedirectHost}</strong></span>` : ''}
    </div>
    <p class="subtitle">Your existing ${safeName} connection has saved permissions. Nothing changes unless you click Continue.</p>
    ${params.allLoopbackRedirects ? `<div class="warn" role="note">Local app warning: this app only redirects to a local loopback address (${safeRedirectHost || 'localhost'}). Only continue if you launched it yourself.</div>` : ''}
    ${safeErr ? `<div class="err" role="alert">${safeErr}</div>` : ''}
    <section class="summary-card" aria-label="What is changing">
      <div class="summary-head"><span class="summary-title">What’s changing</span></div>
      <div class="change-row">
        <div class="change-label">Already allowed</div>
        <div class="pill-group">${
          params.existingScopes.length
            ? params.existingScopes
                .map(scope => `<span class="change-pill">${escapeHtml(formatOAuthScopeLabel(scope))}</span>`)
                .join('')
            : `<span class="consent-hint">None saved yet</span>`
        }</div>
      </div>
      <div class="change-row">
        <div class="change-label">Adding</div>
        <div class="pill-group">${
          addedScopes.length
            ? addedScopes
                .map(scope => `<span class="change-pill is-new">+ ${escapeHtml(formatOAuthScopeLabel(scope))}</span>`)
                .join('')
            : `<span class="consent-hint">No new permissions requested — keeping your current access.</span>`
        }</div>
      </div>
    </section>
    <form id="confirm-upgrade-form" method="POST" action="/oauth/authorize/${safeTx}/confirm">
      <input type="hidden" name="consent_submitted" value="1" />
      <input type="hidden" name="confirm_token" value="${safeToken}" />
      <details class="advanced-box" id="advanced-permissions"${safeErr ? ' open' : ''}>
        <summary>Review &amp; customize permissions (Advanced)</summary>
        <div class="advanced-body">
          <div class="consent-heading">Core permissions</div>
          <div class="consent-group">${coreScopesHtml}</div>
          <div class="consent-heading">Optional permissions</div>
          <div class="consent-group">${optionalScopesHtml}</div>
          <div class="consent-heading">Memory categories</div>
          <div class="consent-group">${memoryKindOptionsHtml}</div>
        </div>
      </details>
      <div class="btn-row">
        <button class="btn" type="submit" name="decision" value="continue">Continue to ${safeName}</button>
        <button class="btn-secondary" type="submit" name="decision" value="decline">Keep current access</button>
      </div>
    </form>
    <p class="fine-print">You can revoke or change access anytime in Briand.</p>
  </main>
</body>
</html>`;
}

export function renderOAuthAuthorizeHtml(params: {
  transactionId: string;
  displayName: string;
  verifiedOrigin?: string;
  redirectUri?: string;
  allLoopbackRedirects?: boolean;
  walletUri?: string;
  walletOrigin?: string;
  walletApproved?: boolean;
  verificationSymbols?: ReadonlyArray<{ id: number; emoji: string; label: string }>;
  requestedScopes: string[];
  existingScopes?: string[];
  existingMemoryScopes?: ConnectorMemoryScope[];
  selectedScopes?: string[];
  selectedMemoryScopes?: ConnectorMemoryScope[];
  isUpgrade?: boolean;
  cspNonce: string;
  errorMessage?: string;
}): string {
  const safeName = escapeHtml(params.displayName);
  const safeTx = escapeHtml(params.transactionId);
  const safeWalletUri = params.walletUri ? escapeHtml(params.walletUri) : '';
  const popupWalletOrigin = (() => {
    if (!params.walletOrigin) return '';
    try {
      return new URL(params.walletOrigin).origin;
    } catch {
      return '';
    }
  })();
  const popupWalletUrl = popupWalletOrigin ? new URL('/dweb-connect', popupWalletOrigin).toString() : '';
  const safeOrigin = params.verifiedOrigin ? escapeHtml(params.verifiedOrigin) : '';
  const redirectHost = formatRedirectHost(params.redirectUri);
  const safeRedirectHost = redirectHost ? escapeHtml(redirectHost) : '';
  const safeErr = params.errorMessage ? escapeHtml(params.errorMessage) : '';
  const safeNonce = escapeHtml(params.cspNonce);
  const approved = Boolean(params.walletApproved);
  const isUpgrade = Boolean(params.isUpgrade);
  const existingScopeSet = new Set(params.existingScopes ?? []);
  const requestedScopeSet = new Set(params.requestedScopes);
  const prefillScopeSet = isUpgrade
    ? new Set(buildUpgradePrefillScopes(params.existingScopes ?? [], params.requestedScopes))
    : undefined;
  const initialSymbols = params.verificationSymbols ?? [];
  const symbolsHtml = initialSymbols
    .map(
      s =>
        `<li class="symbol-card"><span class="symbol-emoji" aria-hidden="true">${escapeHtml(s.emoji)}</span><span class="symbol-label">${escapeHtml(s.label)}</span></li>`,
    )
    .join('');

  const defaultConsentScopeSet = new Set<string>(DEFAULT_CONSENT_OAUTH_SCOPES);
  const selectedScopeSet = params.selectedScopes !== undefined ? new Set(params.selectedScopes) : undefined;
  const initialApprovedScopes = OAUTH_SUPPORTED_SCOPES.filter(scope =>
    selectedScopeSet
      ? selectedScopeSet.has(scope)
      : prefillScopeSet
        ? prefillScopeSet.has(scope)
        : defaultConsentScopeSet.has(scope),
  );
  const checkedScopeSet = new Set<string>(initialApprovedScopes);
  const coreScopesHtml = renderScopeCheckboxes({
    scopes: CORE_CONSENT_SCOPES,
    checkedSet: checkedScopeSet,
    requestedSet: requestedScopeSet,
    existingSet: existingScopeSet,
    isUpgrade,
  });
  const optionalScopesHtml = renderScopeCheckboxes({
    scopes: OPTIONAL_CONSENT_SCOPES,
    checkedSet: checkedScopeSet,
    requestedSet: requestedScopeSet,
    existingSet: existingScopeSet,
    isUpgrade,
  });

  const memSource = params.selectedMemoryScopes ?? params.existingMemoryScopes;
  const existingMemSet = memSource !== undefined ? new Set<string>(memSource) : undefined;
  const initialMemoryScopes: string[] = [];
  const memoryKindOptionsHtml = OAUTH_MEMORY_KIND_LABELS.map(item => {
    const checked =
      existingMemSet !== undefined ? existingMemSet.has('*') || existingMemSet.has(item.kind) : item.defaultChecked;
    if (checked) initialMemoryScopes.push(item.kind);
    return `<label class="consent-row"><input type="checkbox" name="allowed_memory_scopes" value="${escapeHtml(item.kind)}" ${checked ? 'checked' : ''} /><span class="consent-copy"><span class="consent-label">${escapeHtml(item.label)}</span></span></label>`;
  }).join('');

  const initialMode = detectAccessMode(checkedScopeSet);
  const summaryHtml = renderSummaryListItems(buildAccessSummaryItems(checkedScopeSet));
  const uncheckedRequested = params.requestedScopes.filter(scope => !checkedScopeSet.has(scope));
  const uncheckedRequestedHint =
    !isUpgrade && uncheckedRequested.length
      ? `${safeName} also requested ${escapeHtml(uncheckedRequested.map(scope => `“${formatOAuthScopeLabel(scope)}”`).join(', '))} — enable below if you want.`
      : '';
  const initialStage: 'open' | 'symbols' | 'verified' = approved
    ? 'verified'
    : initialSymbols.length === 3
      ? 'symbols'
      : 'open';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>${isUpgrade ? `Update ${safeName} access` : `Connect ${safeName} to Briand`}</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main>
    <div class="brand">${BRIAND_MARK_SVG}<span class="brand-name">Briand<span>.</span></span></div>
    <h1>${isUpgrade ? `Update ${safeName} access` : `Connect ${safeName} to Briand`}</h1>
    <div class="trust-row">
      ${safeOrigin ? `<span class="badge verified">Verified domain: ${safeOrigin}</span>` : `<span class="badge unverified">Unverified app</span>`}
      ${safeRedirectHost ? `<span class="redirect-info">Redirects to <strong>${safeRedirectHost}</strong></span>` : ''}
    </div>
    <p class="subtitle">${
      isUpgrade
        ? `Updating permissions for your existing ${safeName} connection. Saved permissions and requested additions are pre-selected.`
        : `Everything stays in your Enbox wallet. ${safeName} only sees what you approve, and you can disconnect anytime.`
    }</p>
    ${
      params.allLoopbackRedirects
        ? `<div class="warn" role="note">Local app warning: this app only redirects to a local loopback address (${safeRedirectHost || 'localhost'}). Only continue if you launched it yourself.</div>`
        : ''
    }
    ${safeErr ? `<div class="err" role="alert">${safeErr}</div>` : ''}

    <form id="verify-form" method="POST" action="/oauth/authorize/${safeTx}/verify">
      <input type="hidden" name="consent_submitted" value="1" />
      <input type="hidden" id="consent-edited-input" name="consent_edited" value="0" />
      <input type="hidden" id="scopes-edited-input" name="scopes_edited" value="0" />
      <input type="hidden" id="memory-scopes-edited-input" name="memory_scopes_edited" value="0" />
      <input type="hidden" name="initial_approved_scopes" value="${escapeHtml(initialApprovedScopes.join(' '))}" />
      <input type="hidden" name="initial_memory_scopes" value="${escapeHtml(initialMemoryScopes.join(' '))}" />
      <input type="hidden" name="consent_mode" value="${isUpgrade ? 'upgrade_prefilled' : 'initial'}" />

      <section class="summary-card" aria-label="What ${safeName} can do">
        <div class="summary-head">
          <span class="summary-title">${isUpgrade ? 'Updated access' : 'Permissions summary'}</span>
          <span id="access-mode-badge" class="mode-badge" aria-live="polite">${accessModeLabel(initialMode)}</span>
        </div>
        ${
          isUpgrade
            ? ''
            : `<div class="preset-bar" role="group" aria-label="Access level">
          <button type="button" class="preset-btn" data-preset="recommended" aria-pressed="${initialMode === 'recommended' ? 'true' : 'false'}">Recommended</button>
          <button type="button" class="preset-btn" data-preset="readonly" aria-pressed="${initialMode === 'readonly' ? 'true' : 'false'}">Read only</button>
        </div>`
        }
        <ul id="access-summary-list" class="summary-list" aria-live="polite">${summaryHtml}</ul>
        ${isUpgrade ? '' : `<p id="requested-optin-hint" class="summary-note"${uncheckedRequestedHint ? '' : ' hidden'}>${uncheckedRequestedHint}</p>`}
        <details class="advanced-box" id="advanced-permissions"${safeErr ? ' open' : ''}>
          <summary>Customize permissions (Advanced)</summary>
          <div class="advanced-body">
            <div class="consent-heading">Core permissions</div>
            <div class="consent-group">${coreScopesHtml}</div>
            <div class="consent-heading">Optional permissions</div>
            <div class="consent-group">${optionalScopesHtml}</div>
            <div class="consent-heading">Memory categories</div>
            <div class="consent-group">${memoryKindOptionsHtml}</div>
          </div>
        </details>
      </section>

      <section id="action-card" class="action-card" data-stage="${initialStage}" aria-live="polite">
        <div class="stage-open">
          ${
            popupWalletUrl
              ? `<p class="action-text">Approve this connection in your Enbox Wallet.</p>
          <button class="btn btn-full" id="open-wallet-btn" type="button">Open Enbox Wallet</button>
          ${safeWalletUri ? `<noscript><p class="utility-row"><a class="link-btn" href="${safeWalletUri}" target="_blank" rel="noopener noreferrer">Open Enbox Wallet</a></p></noscript>` : ''}
          <p id="popup-blocked-note" class="inline-note" hidden>Pop-up was blocked — allow pop-ups to approve in this browser${safeWalletUri ? `, or <a class="link-btn" id="relay-tab-btn" href="${safeWalletUri}" target="_blank" rel="noopener noreferrer">open in a new tab</a>.` : '.'}</p>
          <p id="popup-closed-note" class="inline-note" hidden>Wallet window closed before connecting. Click Open Enbox Wallet to try again.</p>
          ${safeWalletUri ? `<p class="utility-row"><span>Wallet on another browser or phone?</span><button class="link-btn" id="copy-wallet-btn" type="button">Copy wallet link</button></p>` : ''}`
              : safeWalletUri
                ? `<p class="action-text">Approve this connection in your Enbox Wallet.</p>
          <a class="btn btn-full" id="open-wallet-btn" href="${safeWalletUri}" target="_blank" rel="noopener noreferrer">Open Enbox Wallet</a>
          <p class="utility-row"><span>Using another browser or phone?</span><button class="link-btn" id="copy-wallet-btn" type="button">Copy wallet link</button></p>`
                : `<p class="action-text">Approve this request in the Enbox Wallet window you already opened.</p>`
          }
        </div>

        <div class="stage-popup">
          <p class="action-text">Approve the request in the Enbox Wallet window.</p>
          <div><span id="popup-status" class="status-pill">Waiting for Enbox Wallet…</span></div>
          <p class="utility-row"><span>Window closed or wallet elsewhere?</span><button class="link-btn" id="reopen-popup-btn" type="button">Reopen wallet</button>${safeWalletUri ? `<span>·</span><button class="link-btn" id="copy-popup-fallback-btn" type="button">Copy wallet link</button>` : ''}</p>
        </div>

        <div class="stage-symbols">
          <p id="verify-hint" class="action-text">Select these 3 symbols in your Enbox Wallet, then tap Approve.</p>
          <ul id="verify-symbols" class="symbol-grid" aria-label="Verification symbols">${symbolsHtml}</ul>
          ${
            safeWalletUri
              ? `<p class="utility-row"><span>Need the link again?</span><button class="link-btn" id="copy-wallet-fallback-btn" type="button">Copy link</button>${popupWalletUrl ? `<span>·</span><button class="link-btn" id="symbols-popup-btn" type="button">Approve in this browser</button>` : `<span>·</span><a class="link-btn" id="reopen-wallet-btn" href="${safeWalletUri}" target="_blank" rel="noopener noreferrer">Reopen wallet</a>`}</p>`
              : ''
          }
        </div>

        <div class="stage-verified">
          <div id="verified-pill" class="ok-pill">✓ Wallet verified</div>
          <p id="verified-text" class="action-text action-text-after-pill">${safeErr ? 'Fix the selection above, then continue.' : `Click below to finish connecting ${safeName}.`}</p>
          <button class="btn btn-full" id="connect-submit-btn" type="submit"${approved ? '' : ' hidden'}>Continue to ${safeName}</button>
        </div>

        <div class="stage-terminal">
          <div id="terminal-pill" class="status-pill is-denied terminal-pill">Connection stopped</div>
          <p id="terminal-text" class="action-text action-text-after-pill action-text-last">Close this tab and try again from ${safeName}.</p>
        </div>

        <div id="wallet-status-wrap"><span id="wallet-status" class="status-pill"${initialStage === 'symbols' ? '' : ' hidden'}>${initialStage === 'symbols' ? 'Waiting for approval in Enbox Wallet…' : 'Waiting for Enbox Wallet…'}</span></div>
      </section>
    </form>

    <p class="fine-print">Saves and new collections always ask for your approval in Briand first.</p>
  </main>
  <script nonce="${safeNonce}">
    (function() {
      var txId = ${safeInlineJson(params.transactionId)};
      var appName = ${safeInlineJson(params.displayName)};
      var walletUri = ${safeInlineJson(params.walletUri ?? '')};
      var popupWalletOrigin = ${safeInlineJson(popupWalletOrigin)};
      var popupWalletUrl = ${safeInlineJson(popupWalletUrl)};
      var requestedScopes = ${safeInlineJson(params.requestedScopes)};
      var scopeLabels = ${safeInlineJson(OAUTH_SCOPE_LABELS)};
      var recommendedScopes = ${safeInlineJson([...DEFAULT_CONSENT_OAUTH_SCOPES])};
      var readOnlyScopes = ${safeInlineJson([...READ_ONLY_CONSENT_OAUTH_SCOPES])};
      var isUpgradePage = ${isUpgrade ? 'true' : 'false'};
      var actionCard = document.getElementById('action-card');
      var openBtn = document.getElementById('open-wallet-btn');
      var reopenBtn = document.getElementById('reopen-wallet-btn');
      var reopenPopupBtn = document.getElementById('reopen-popup-btn');
      var symbolsPopupBtn = document.getElementById('symbols-popup-btn');
      var copyBtn = document.getElementById('copy-wallet-btn');
      var copyPopupFallbackBtn = document.getElementById('copy-popup-fallback-btn');
      var copyFallbackBtn = document.getElementById('copy-wallet-fallback-btn');
      var popupStatusEl = document.getElementById('popup-status');
      var popupBlockedNote = document.getElementById('popup-blocked-note');
      var popupClosedNote = document.getElementById('popup-closed-note');
      var statusEl = document.getElementById('wallet-status');
      var verifiedText = document.getElementById('verified-text');
      var terminalPill = document.getElementById('terminal-pill');
      var terminalText = document.getElementById('terminal-text');
      var symbolsEl = document.getElementById('verify-symbols');
      var formEl = document.getElementById('verify-form');
      var submitBtn = document.getElementById('connect-submit-btn');
      var advancedEl = document.getElementById('advanced-permissions');
      var summaryListEl = document.getElementById('access-summary-list');
      var optInHintEl = document.getElementById('requested-optin-hint');
      var modeBadgeEl = document.getElementById('access-mode-badge');
      var presetBtns = document.querySelectorAll('.preset-btn');
      var consentEditedInput = document.getElementById('consent-edited-input');
      var scopesEditedInput = document.getElementById('scopes-edited-input');
      var memoryEditedInput = document.getElementById('memory-scopes-edited-input');
      var ready = ${approved ? 'true' : 'false'};
      var upgradePrefilled = ${isUpgrade ? 'true' : 'false'};
      var consentEdited = false;
      var submitted = false;
      var popupWin = null;
      var popupHelloTimer = null;
      var popupClosedTimer = null;
      var popupGraceTimer = null;
      var popupLoaded = false;
      var popupSettled = false;
      var popupMsgHandler = null;
      var popupSessionId = 0;

      var DWEB_HELLO = 'enbox-connect-hello';
      var DWEB_LOADED = 'enbox-connect-loaded';
      var DWEB_REQUEST = 'enbox-connect-request';
      var DWEB_RESPONSE = 'enbox-connect-response';
      var DWEB_ACK = 'enbox-connect-ack';

      function setStage(stage) {
        if (!actionCard) return;
        actionCard.dataset.stage = stage;
        if (statusEl && stage !== 'symbols' && stage !== 'open') statusEl.hidden = true;
      }

      function currentScopes() {
        if (!formEl) return [];
        var out = [];
        var boxes = formEl.querySelectorAll('input[name="approved_scopes"]');
        for (var i = 0; i < boxes.length; i++) {
          if (boxes[i].checked) out.push(boxes[i].value);
        }
        return out;
      }

      function sameScopes(list, target) {
        if (list.length !== target.length) return false;
        var map = {};
        for (var i = 0; i < list.length; i++) map[list[i]] = true;
        for (var j = 0; j < target.length; j++) if (!map[target[j]]) return false;
        return true;
      }

      function buildSummary(scopes) {
        var set = {};
        var dataCount = 0;
        for (var i = 0; i < scopes.length; i++) {
          set[scopes[i]] = true;
          if (scopes[i] !== 'offline_access') dataCount++;
        }
        if (dataCount === 0) {
          return [{ title: 'No permissions selected yet', detail: 'Open Customize permissions below and pick at least one item.', warn: true }];
        }
        var items = [
          { title: 'Profile', detail: 'Read your Enbox identity profile (name, bio, links — read-only).' }
        ];
        if (set['memory:read'] && set['memory:propose']) {
          items.push({ title: 'Memories', detail: 'Read your memories and suggest new ones for review.' });
        } else if (set['memory:read']) {
          items.push({ title: 'Memories', detail: 'Read your saved memories only.' });
        } else if (set['memory:propose']) {
          items.push({ title: 'Memories', detail: 'Suggest new memories for your review (cannot read existing ones).' });
        }
        if (set['module:read'] && set['module:prepare']) {
          items.push({ title: 'Collections', detail: 'Read collections you approve and prepare saves for your approval.' });
        } else if (set['module:read']) {
          items.push({ title: 'Collections', detail: 'Read collections you approve — nothing is changed.' });
        } else if (set['module:prepare']) {
          items.push({ title: 'Collections', detail: 'Prepare saves for your approval in Briand.' });
        }
        if (set['apps:publish']) {
          items.push({ title: 'Personal apps', detail: 'Build private apps and publish them to public web links.' });
        } else if (set['apps:manage']) {
          items.push({ title: 'Personal apps', detail: 'Build private previews (never published without your approval).' });
        }
        if (set['session:read'] && set['conversation:sync']) {
          items.push({ title: 'Chat history', detail: 'Search past synced chats and copy chats you choose into Briand.' });
        } else if (set['session:read']) {
          items.push({ title: 'Chat history', detail: 'Search past chats synced to Briand.' });
        } else if (set['conversation:sync']) {
          items.push({ title: 'Chat history', detail: 'Copy chats you choose into Briand.' });
        }
        if (set['offline_access']) {
          items.push({ title: 'Stay connected', detail: 'Keep access refreshed until you disconnect in Briand.' });
        }
        return items;
      }

      function refreshSummary() {
        var scopes = currentScopes();
        var mode = sameScopes(scopes, recommendedScopes)
          ? 'recommended'
          : sameScopes(scopes, readOnlyScopes)
            ? 'readonly'
            : 'custom';
        if (modeBadgeEl) {
          modeBadgeEl.textContent = mode === 'recommended' ? 'Recommended' : mode === 'readonly' ? 'Read only' : 'Custom';
        }
        for (var p = 0; p < presetBtns.length; p++) {
          var key = presetBtns[p].getAttribute('data-preset');
          presetBtns[p].setAttribute('aria-pressed', key === mode ? 'true' : 'false');
        }
        if (!summaryListEl) return;
        summaryListEl.textContent = '';
        var items = buildSummary(scopes);
        for (var i = 0; i < items.length; i++) {
          var li = document.createElement('li');
          li.className = 'summary-item' + (items[i].warn ? ' is-warn' : '');
          var dot = document.createElement('span');
          dot.className = 'summary-dot';
          dot.setAttribute('aria-hidden', 'true');
          var body = document.createElement('div');
          var strong = document.createElement('strong');
          strong.textContent = items[i].title + ': ';
          body.appendChild(strong);
          body.appendChild(document.createTextNode(items[i].detail));
          li.appendChild(dot);
          li.appendChild(body);
          summaryListEl.appendChild(li);
        }
        if (optInHintEl && !isUpgradePage) {
          var checkedMap = {};
          for (var c = 0; c < scopes.length; c++) checkedMap[scopes[c]] = true;
          var missingReq = [];
          for (var r = 0; r < requestedScopes.length; r++) {
            var reqScope = requestedScopes[r];
            if (!checkedMap[reqScope]) {
              missingReq.push('“' + (scopeLabels[reqScope] || reqScope) + '”');
            }
          }
          if (missingReq.length > 0) {
            optInHintEl.hidden = false;
            optInHintEl.textContent = appName + ' also requested ' + missingReq.join(', ') + ' — enable below if you want.';
          } else {
            optInHintEl.hidden = true;
          }
        }
      }

      function applyScopePreset(targetScopes) {
        if (!formEl) return;
        var map = {};
        for (var i = 0; i < targetScopes.length; i++) map[targetScopes[i]] = true;
        var boxes = formEl.querySelectorAll('input[name="approved_scopes"]');
        for (var j = 0; j < boxes.length; j++) {
          boxes[j].checked = Boolean(map[boxes[j].value]);
        }
        consentEdited = true;
        if (consentEditedInput) consentEditedInput.value = '1';
        if (scopesEditedInput) scopesEditedInput.value = '1';
        refreshSummary();
      }

      for (var b = 0; b < presetBtns.length; b++) {
        presetBtns[b].addEventListener('click', function() {
          var preset = this.getAttribute('data-preset');
          applyScopePreset(preset === 'readonly' ? readOnlyScopes : recommendedScopes);
        });
      }

      if (formEl) {
        formEl.addEventListener('change', function(e) {
          var target = e && e.target;
          if (!target || (target.name !== 'approved_scopes' && target.name !== 'allowed_memory_scopes')) return;
          consentEdited = true;
          if (consentEditedInput) consentEditedInput.value = '1';
          if (target.name === 'approved_scopes') {
            if (target.value === 'apps:publish' && target.checked) {
              var manageBox = formEl.querySelector('input[name="approved_scopes"][value="apps:manage"]');
              if (manageBox) manageBox.checked = true;
            } else if (target.value === 'apps:manage' && !target.checked) {
              var publishBox = formEl.querySelector('input[name="approved_scopes"][value="apps:publish"]');
              if (publishBox) publishBox.checked = false;
            }
            if (scopesEditedInput) scopesEditedInput.value = '1';
            refreshSummary();
          } else if (target.name === 'allowed_memory_scopes') {
            if (memoryEditedInput) memoryEditedInput.value = '1';
          }
        });
      }

      function applyUpgradePrefill(prefillScopes, memScopes) {
        if (!formEl || !Array.isArray(prefillScopes)) return false;
        var changed = false;
        var scopeSet = {};
        for (var i = 0; i < prefillScopes.length; i++) scopeSet[prefillScopes[i]] = true;
        var scopeBoxes = formEl.querySelectorAll('input[name="approved_scopes"]');
        for (var j = 0; j < scopeBoxes.length; j++) {
          var shouldCheck = Boolean(scopeSet[scopeBoxes[j].value]);
          if (scopeBoxes[j].checked !== shouldCheck) {
            scopeBoxes[j].checked = shouldCheck;
            changed = true;
          }
        }
        if (Array.isArray(memScopes)) {
          var memSet = {};
          for (var k = 0; k < memScopes.length; k++) memSet[memScopes[k]] = true;
          var memBoxes = formEl.querySelectorAll('input[name="allowed_memory_scopes"]');
          for (var m = 0; m < memBoxes.length; m++) {
            var shouldCheckMem = Boolean(memSet['*'] || memSet[memBoxes[m].value]);
            if (memBoxes[m].checked !== shouldCheckMem) {
              memBoxes[m].checked = shouldCheckMem;
              changed = true;
            }
          }
        }
        upgradePrefilled = true;
        refreshSummary();
        return changed;
      }

      function cleanupPopup(closeWindow) {
        popupSessionId += 1;
        if (popupHelloTimer) { clearInterval(popupHelloTimer); popupHelloTimer = null; }
        if (popupClosedTimer) { clearInterval(popupClosedTimer); popupClosedTimer = null; }
        if (popupGraceTimer) { clearTimeout(popupGraceTimer); popupGraceTimer = null; }
        if (popupMsgHandler) {
          window.removeEventListener('message', popupMsgHandler);
          popupMsgHandler = null;
        }
        var win = popupWin;
        popupWin = null;
        popupLoaded = false;
        popupSettled = true;
        if (closeWindow && win) {
          try { if (!win.closed) win.close(); } catch (e) {}
        }
      }

      function renderSymbols(symbols) {
        if (!symbolsEl || !Array.isArray(symbols) || symbols.length !== 3) return;
        cleanupPopup(false);
        symbolsEl.textContent = '';
        for (var i = 0; i < symbols.length; i++) {
          var item = symbols[i];
          var li = document.createElement('li');
          li.className = 'symbol-card';
          var emoji = document.createElement('span');
          emoji.className = 'symbol-emoji';
          emoji.setAttribute('aria-hidden', 'true');
          emoji.textContent = String(item.emoji || '');
          var label = document.createElement('span');
          label.className = 'symbol-label';
          label.textContent = String(item.label || '');
          li.appendChild(emoji);
          li.appendChild(label);
          symbolsEl.appendChild(li);
        }
        setStage('symbols');
        if (statusEl && !ready) {
          statusEl.hidden = false;
          statusEl.className = 'status-pill';
          statusEl.textContent = 'Waiting for approval in Enbox Wallet…';
        }
      }

      function showTerminal(title, message) {
        cleanupPopup(false);
        setStage('terminal');
        if (terminalPill) terminalPill.textContent = title;
        if (terminalText) terminalText.textContent = message;
        if (submitBtn) submitBtn.disabled = true;
      }

      function submitCompletion() {
        if (submitted || !formEl) return;
        submitted = true;
        if (submitBtn) {
          submitBtn.hidden = false;
          submitBtn.disabled = true;
          submitBtn.textContent = 'Connecting…';
        }
        formEl.submit();
      }

      function openRelayPopup(ev) {
        if (!walletUri) return;
        if (statusEl && !ready) {
          statusEl.hidden = false;
          statusEl.className = 'status-pill';
          statusEl.textContent = 'Waiting for Enbox Wallet…';
        }
        try {
          var w = 500, h = 700;
          var left = Math.max(0, Math.round((window.screenX || 0) + ((window.outerWidth || window.screen.width) - w) / 2));
          var top = Math.max(0, Math.round((window.screenY || 0) + ((window.outerHeight || window.screen.height) - h) / 2));
          var popup = window.open(walletUri, 'enbox_wallet_oauth', 'width=' + w + ',height=' + h + ',left=' + left + ',top=' + top);
          if (popup) ev.preventDefault();
        } catch (e) {}
      }

      function startSameBrowserPopup() {
        if (!popupWalletUrl || !popupWalletOrigin || ready) return;
        cleanupPopup(true);
        if (popupBlockedNote) popupBlockedNote.hidden = true;
        if (popupClosedNote) popupClosedNote.hidden = true;
        if (statusEl) statusEl.hidden = true;
        popupSettled = false;
        popupLoaded = false;
        var session = popupSessionId;

        var onMessage = function(event) {
          if (session !== popupSessionId || popupSettled) return;
          if (!popupWin || event.origin !== popupWalletOrigin || event.source !== popupWin) return;
          var msg = event.data;
          if (!msg || typeof msg !== 'object') return;

          if (msg.type === DWEB_LOADED && !popupLoaded) {
            if (msg.walletOrigin !== popupWalletOrigin || !msg.walletEpk || typeof msg.walletEpk !== 'object') return;
            popupLoaded = true;
            if (popupHelloTimer) { clearInterval(popupHelloTimer); popupHelloTimer = null; }
            if (popupStatusEl) {
              popupStatusEl.className = 'status-pill';
              popupStatusEl.textContent = 'Connecting to Enbox Wallet…';
            }
            var targetWin = popupWin;
            fetch('/oauth/authorize/' + encodeURIComponent(txId) + '/popup-request', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ walletEpk: msg.walletEpk, walletOrigin: msg.walletOrigin }),
            })
              .then(function(r) {
                return r.json().then(function(body) { return { ok: r.ok, body: body }; });
              })
              .then(function(res) {
                if (session !== popupSessionId || popupSettled) return;
                if (!res.ok || !res.body || typeof res.body.jwe !== 'string') {
                  cleanupPopup(true);
                  setStage('open');
                  if (popupClosedNote) {
                    popupClosedNote.hidden = false;
                    popupClosedNote.textContent = (res.body && res.body.error_description) || 'Could not reach Enbox Wallet. Try again or copy the wallet link.';
                  }
                  return;
                }
                if (targetWin && !targetWin.closed) {
                  targetWin.postMessage({ type: DWEB_REQUEST, jwe: res.body.jwe }, popupWalletOrigin);
                }
                if (popupStatusEl) {
                  popupStatusEl.className = 'status-pill';
                  popupStatusEl.textContent = 'Approve in the Enbox Wallet window…';
                }
              })
              .catch(function() {
                if (session !== popupSessionId || popupSettled) return;
                cleanupPopup(true);
                setStage('open');
                if (popupClosedNote) {
                  popupClosedNote.hidden = false;
                  popupClosedNote.textContent = 'Could not reach Briand to prepare the wallet request. Please try again.';
                }
              });
            return;
          }

          if (msg.type === DWEB_RESPONSE) {
            if (typeof msg.payload !== 'string') return;
            popupSettled = true;
            if (popupHelloTimer) { clearInterval(popupHelloTimer); popupHelloTimer = null; }
            if (popupClosedTimer) { clearInterval(popupClosedTimer); popupClosedTimer = null; }
            if (popupGraceTimer) { clearTimeout(popupGraceTimer); popupGraceTimer = null; }
            var ackWin = popupWin;
            if (popupMsgHandler) {
              window.removeEventListener('message', popupMsgHandler);
              popupMsgHandler = null;
            }
            if (popupStatusEl) {
              popupStatusEl.className = 'status-pill';
              popupStatusEl.textContent = 'Verifying wallet approval…';
            }
            fetch('/oauth/authorize/' + encodeURIComponent(txId) + '/popup-response', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ payload: msg.payload }),
            })
              .then(function(r) {
                return r.json().then(function(body) { return { ok: r.ok, body: body }; });
              })
              .then(function(res) {
                if (session !== popupSessionId) return;
                if (!res.ok) {
                  setStage('open');
                  if (popupClosedNote) {
                    popupClosedNote.hidden = false;
                    popupClosedNote.textContent = (res.body && res.body.error_description) || 'Could not verify wallet approval. Please try again.';
                  }
                  return;
                }
                if (res.body && res.body.denied) {
                  try { if (ackWin && !ackWin.closed) ackWin.close(); } catch (e) {}
                  showTerminal('Request cancelled', 'Cancelled in Enbox Wallet. Close this tab and try again from ' + appName + '.');
                  return;
                }
                try {
                  if (ackWin && !ackWin.closed) {
                    ackWin.postMessage({ type: DWEB_ACK }, popupWalletOrigin);
                  }
                } catch (e) {}
                popupWin = null;
                pollStatusOnce();
              })
              .catch(function() {
                if (session !== popupSessionId) return;
                setStage('open');
                if (popupClosedNote) {
                  popupClosedNote.hidden = false;
                  popupClosedNote.textContent = 'Could not finish verification. Please try again.';
                }
              });
          }
        };

        popupMsgHandler = onMessage;
        window.addEventListener('message', onMessage);

        var w = 500, h = 700;
        var left = Math.max(0, Math.round((window.screenX || 0) + ((window.outerWidth || window.screen.width) - w) / 2));
        var top = Math.max(0, Math.round((window.screenY || 0) + ((window.outerHeight || window.screen.height) - h) / 2));
        var features = 'width=' + w + ',height=' + h + ',menubar=no,toolbar=no,location=no,status=no,left=' + left + ',top=' + top;
        var opened = null;
        try {
          opened = window.open(popupWalletUrl, 'enbox-dweb-connect', features);
        } catch (e) {
          opened = null;
        }
        if (!opened) {
          cleanupPopup(false);
          setStage('open');
          if (popupBlockedNote) popupBlockedNote.hidden = false;
          return;
        }
        popupWin = opened;
        setStage('popup');
        if (popupStatusEl) {
          popupStatusEl.className = 'status-pill';
          popupStatusEl.textContent = 'Waiting for Enbox Wallet…';
        }

        popupHelloTimer = setInterval(function() {
          if (session !== popupSessionId || popupSettled || popupLoaded || !popupWin || popupWin.closed) {
            if (popupHelloTimer) { clearInterval(popupHelloTimer); popupHelloTimer = null; }
            return;
          }
          try {
            popupWin.postMessage({ type: DWEB_HELLO }, popupWalletOrigin);
          } catch (e) {}
        }, 200);

        popupClosedTimer = setInterval(function() {
          if (session !== popupSessionId || popupSettled || !popupWin || !popupWin.closed) return;
          if (popupClosedTimer) { clearInterval(popupClosedTimer); popupClosedTimer = null; }
          if (!popupLoaded) {
            cleanupPopup(false);
            setStage('open');
            if (popupClosedNote) {
              popupClosedNote.hidden = false;
              popupClosedNote.textContent = 'Wallet window closed before connecting. Click Open Enbox Wallet to try again.';
            }
            return;
          }
          popupGraceTimer = setTimeout(function() {
            if (session !== popupSessionId || popupSettled) return;
            cleanupPopup(false);
            setStage('open');
            if (popupClosedNote) {
              popupClosedNote.hidden = false;
              popupClosedNote.textContent = 'Wallet window closed before approving. Click Open Enbox Wallet to try again.';
            }
          }, 1500);
        }, 500);
      }

      function copyWalletLink(btn, idleText) {
        if (!walletUri || !btn) return;
        function markCopied() {
          btn.textContent = 'Copied link';
          var targetStatus = (actionCard && actionCard.dataset.stage === 'popup' && popupStatusEl) ? popupStatusEl : statusEl;
          if (targetStatus && !ready) {
            targetStatus.hidden = false;
            targetStatus.className = 'status-pill';
            targetStatus.textContent = 'Open the link in your wallet browser to continue…';
          }
          setTimeout(function() { btn.textContent = idleText; }, 2200);
        }
        function fallbackCopy() {
          try {
            var ta = document.createElement('textarea');
            ta.value = walletUri;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            var ok = document.execCommand && document.execCommand('copy');
            document.body.removeChild(ta);
            if (ok) {
              markCopied();
              return;
            }
          } catch (e) {}
          var targetStatus = (actionCard && actionCard.dataset.stage === 'popup' && popupStatusEl) ? popupStatusEl : statusEl;
          if (targetStatus && !ready) {
            targetStatus.hidden = false;
            targetStatus.className = 'status-pill is-denied';
            targetStatus.textContent = 'Could not copy automatically — right-click the wallet link to copy it.';
          }
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(walletUri).then(markCopied).catch(fallbackCopy);
        } else {
          fallbackCopy();
        }
      }

      if (openBtn) {
        if (popupWalletUrl) openBtn.addEventListener('click', startSameBrowserPopup);
        else openBtn.addEventListener('click', openRelayPopup);
      }
      if (reopenPopupBtn) reopenPopupBtn.addEventListener('click', startSameBrowserPopup);
      if (symbolsPopupBtn) symbolsPopupBtn.addEventListener('click', startSameBrowserPopup);
      if (reopenBtn) reopenBtn.addEventListener('click', openRelayPopup);
      if (copyBtn) copyBtn.addEventListener('click', function() { copyWalletLink(copyBtn, 'Copy wallet link'); });
      if (copyPopupFallbackBtn) copyPopupFallbackBtn.addEventListener('click', function() { copyWalletLink(copyPopupFallbackBtn, 'Copy wallet link'); });
      if (copyFallbackBtn) copyFallbackBtn.addEventListener('click', function() { copyWalletLink(copyFallbackBtn, 'Copy link'); });

      if (formEl) {
        formEl.addEventListener('submit', function() {
          submitted = true;
          if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = 'Connecting…';
          }
        });
      }

      window.addEventListener('pagehide', function() { cleanupPopup(false); });

      var pollTimer = null;
      function pollStatusOnce() {
        if (ready) return;
        fetch('/oauth/authorize/' + encodeURIComponent(txId) + '/status')
          .then(function(r) { return r.ok ? r.json() : null; })
          .then(function(data) {
            if (!data) return;
            if (Array.isArray(data.verification_symbols) && data.verification_symbols.length === 3 && !ready) {
              renderSymbols(data.verification_symbols);
            }
            if (data.has_wallet_response && !ready) {
              ready = true;
              if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
              cleanupPopup(false);
              setStage('verified');
              if (data.is_upgrade && Array.isArray(data.prefill_scopes) && !upgradePrefilled && !consentEdited) {
                var changed = applyUpgradePrefill(data.prefill_scopes, data.existing_memory_scopes);
                if (changed) {
                  if (advancedEl) advancedEl.open = true;
                  if (verifiedText) {
                    verifiedText.textContent = 'Review the updated permissions above, then continue to ' + appName + '.';
                  }
                  if (submitBtn) {
                    submitBtn.hidden = false;
                    submitBtn.disabled = false;
                  }
                  return;
                }
              }
              if (verifiedText) {
                verifiedText.textContent = 'Approved in Enbox Wallet — connecting to ' + appName + '…';
              }
              submitCompletion();
            } else if (data.status === 'cancelled' || data.status === 'failed') {
              if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
              showTerminal('Request cancelled', 'Cancelled in Enbox Wallet. Close this tab and try again from ' + appName + '.');
            } else if (data.status === 'expired' || data.status === 'exhausted') {
              if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
              showTerminal('Request expired', 'This sign-in link expired. Close this tab and start again from ' + appName + '.');
            } else if (data.status === 'completed') {
              if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
            }
          })
          .catch(function() {});
      }

      if (!ready) {
        pollTimer = setInterval(pollStatusOnce, 1200);
      }
    })();
  </script>
</body>
</html>`;
}
