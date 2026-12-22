import type { ConnectorMemoryScope } from '@briand/shared/capability-contract';
import { OAUTH_SUPPORTED_SCOPES } from '../../wallet-oauth/connect-controller.js';
import { BRIAND_MARK_SVG } from '../brand.js';
import {
  CORE_CONSENT_SCOPES,
  formatOAuthScopeLabel,
  OAUTH_MEMORY_KIND_LABELS,
  OPTIONAL_CONSENT_SCOPES,
  SCOPE_HINTS,
  type SummaryItem,
} from './scopes.js';
import { SHARED_STYLES } from './styles.js';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Escapes values embedded inside an inline <script> tag so untrusted strings can never break out via `</script>`. */
export function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function renderSummaryListItems(items: readonly SummaryItem[]): string {
  return items
    .map(
      item =>
        `<li class="summary-item${item.tone === 'warn' ? ' is-warn' : ''}"><span class="summary-dot" aria-hidden="true"></span><div><strong>${escapeHtml(item.title)}:</strong> ${escapeHtml(item.detail)}</div></li>`,
    )
    .join('');
}

export function renderScopeCheckboxes(params: {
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

export function renderOAuthPageShell(params: {
  title: string;
  mainAttr?: string;
  bodyHtml: string;
  scriptHtml?: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>${params.title}</title>
  <style>${SHARED_STYLES}</style>
</head>
<body>
  <main${params.mainAttr ? ` ${params.mainAttr}` : ''}>
    <div class="brand">${BRIAND_MARK_SVG}<span class="brand-name">Briand<span>.</span></span></div>
    ${params.bodyHtml}
  </main>${params.scriptHtml ? `\n  ${params.scriptHtml}` : ''}
</body>
</html>`;
}

export function renderTrustRow(params: {
  safeOrigin: string;
  safeRedirectHost: string;
  walletVerified?: boolean;
}): string {
  return `<div class="trust-row">
      ${params.walletVerified ? `<span class="ok-pill">✓ Wallet verified</span>\n      ` : ''}${params.safeOrigin ? `<span class="badge verified">Verified domain: ${params.safeOrigin}</span>` : `<span class="badge unverified">Unverified app</span>`}
      ${params.safeRedirectHost ? `<span class="redirect-info">Redirects to <strong>${params.safeRedirectHost}</strong></span>` : ''}
    </div>`;
}

export function renderLoopbackWarning(allLoopbackRedirects: boolean | undefined, safeRedirectHost: string): string {
  return allLoopbackRedirects
    ? `<div class="warn" role="note">Local app warning: this app only redirects to a local loopback address (${safeRedirectHost || 'localhost'}). Only continue if you launched it yourself.</div>`
    : '';
}

export function renderAdvancedPermissionsDetails(params: {
  summaryLabel: string;
  open: boolean;
  checkedScopeSet: ReadonlySet<string>;
  requestedScopeSet: ReadonlySet<string>;
  existingScopeSet: ReadonlySet<string>;
  isUpgrade: boolean;
  memoryScopes: readonly ConnectorMemoryScope[] | undefined;
}): { html: string; initialMemoryScopes: string[] } {
  const coreScopesHtml = renderScopeCheckboxes({
    scopes: CORE_CONSENT_SCOPES,
    checkedSet: params.checkedScopeSet,
    requestedSet: params.requestedScopeSet,
    existingSet: params.existingScopeSet,
    isUpgrade: params.isUpgrade,
  });
  const optionalScopesHtml = renderScopeCheckboxes({
    scopes: OPTIONAL_CONSENT_SCOPES,
    checkedSet: params.checkedScopeSet,
    requestedSet: params.requestedScopeSet,
    existingSet: params.existingScopeSet,
    isUpgrade: params.isUpgrade,
  });
  const memSet = params.memoryScopes !== undefined ? new Set<string>(params.memoryScopes) : undefined;
  const initialMemoryScopes: string[] = [];
  const memoryKindOptionsHtml = OAUTH_MEMORY_KIND_LABELS.map(item => {
    const checked = memSet !== undefined ? memSet.has('*') || memSet.has(item.kind) : item.defaultChecked;
    if (checked) initialMemoryScopes.push(item.kind);
    return `<label class="consent-row"><input type="checkbox" name="allowed_memory_scopes" value="${escapeHtml(item.kind)}" ${checked ? 'checked' : ''} /><span class="consent-copy"><span class="consent-label">${escapeHtml(item.label)}</span></span></label>`;
  }).join('');
  return {
    initialMemoryScopes,
    html: `<details class="advanced-box" id="advanced-permissions"${params.open ? ' open' : ''}>
        <summary>${params.summaryLabel}</summary>
        <div class="advanced-body">
          <div class="consent-heading">Core permissions</div>
          <div class="consent-group">${coreScopesHtml}</div>
          <div class="consent-heading">Optional permissions</div>
          <div class="consent-group">${optionalScopesHtml}</div>
          <div class="consent-heading">Memory categories</div>
          <div class="consent-group">${memoryKindOptionsHtml}</div>
        </div>
      </details>`,
  };
}
