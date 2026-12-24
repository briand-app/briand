import type { ConnectorMemoryScope } from '@briand/shared/capability-contract';
import { DEFAULT_CONSENT_OAUTH_SCOPES, OAUTH_SUPPORTED_SCOPES } from '../../wallet-oauth/connect-controller.js';
import { renderOAuthAuthorizeScript } from './authorize-script.js';
import {
  escapeHtml,
  renderAdvancedPermissionsDetails,
  renderLoopbackWarning,
  renderOAuthPageShell,
  renderSummaryListItems,
  renderTrustRow,
} from './layout.js';
import {
  ACCESS_SUMMARY_CONFIG,
  accessModeLabel,
  buildAccessSummaryItems,
  buildUpgradePrefillScopes,
  detectAccessMode,
  formatOAuthScopeLabel,
  formatRedirectHost,
  OAUTH_MEMORY_KIND_LABELS,
  READ_ONLY_CONSENT_OAUTH_SCOPES,
} from './scopes.js';

const ALL_CONCRETE_MEMORY_KINDS = OAUTH_MEMORY_KIND_LABELS.map(item => item.kind);
const MEMORY_KIND_LABEL_MAP = new Map<string, string>(OAUTH_MEMORY_KIND_LABELS.map(item => [item.kind, item.label]));

function expandConcreteMemoryKinds(scopes: readonly ConnectorMemoryScope[]): ConnectorMemoryScope[] {
  const set = new Set<string>(scopes);
  if (set.has('*')) return [...ALL_CONCRETE_MEMORY_KINDS];
  return ALL_CONCRETE_MEMORY_KINDS.filter(kind => set.has(kind));
}

export function renderOAuthErrorHtml(params: { title: string; message: string }): string {
  const safeTitle = escapeHtml(params.title);
  const safeMessage = escapeHtml(params.message);
  return renderOAuthPageShell({
    title: `${safeTitle} — Briand`,
    mainAttr: 'role="alert"',
    bodyHtml: `<h1>${safeTitle}</h1>
    <div class="err">${safeMessage}</div>
    <p class="fine-print">You can close this tab and start connecting again from your AI tool.</p>`,
  });
}

export function renderOAuthUpgradeConfirmHtml(params: {
  transactionId: string;
  displayName: string;
  verifiedOrigin?: string;
  redirectUri?: string;
  allLoopbackRedirects?: boolean;
  consentCsrf?: string;
  existingScopes: string[];
  requestedScopes: string[];
  selectedScopes?: string[];
  existingMemoryScopes: ConnectorMemoryScope[];
  selectedMemoryScopes?: ConnectorMemoryScope[];
  errorMessage?: string;
}): string {
  const safeName = escapeHtml(params.displayName);
  const safeTx = escapeHtml(params.transactionId);
  const safeConsentCsrf = params.consentCsrf ? escapeHtml(params.consentCsrf) : '';
  const safeOrigin = params.verifiedOrigin ? escapeHtml(params.verifiedOrigin) : '';
  const redirectHost = formatRedirectHost(params.redirectUri);
  const safeRedirectHost = redirectHost ? escapeHtml(redirectHost) : '';
  const safeErr = params.errorMessage ? escapeHtml(params.errorMessage) : '';
  const existingScopeSet = new Set(params.existingScopes);
  const requestedScopeSet = new Set(params.requestedScopes);
  const checkedScopeSet = new Set(
    params.selectedScopes ?? buildUpgradePrefillScopes(params.existingScopes, params.requestedScopes),
  );
  const effectiveMemoryScopes = params.selectedMemoryScopes ?? params.existingMemoryScopes;
  const existingMemoryKinds = expandConcreteMemoryKinds(params.existingMemoryScopes);
  const selectedMemoryKinds = expandConcreteMemoryKinds(effectiveMemoryScopes);
  const existingMemorySet = new Set(existingMemoryKinds);
  const selectedMemorySet = new Set(selectedMemoryKinds);
  const addedScopes = [...checkedScopeSet].filter(scope => !existingScopeSet.has(scope));
  const removedScopes = [...existingScopeSet].filter(scope => !checkedScopeSet.has(scope));
  const addedMemoryKinds = selectedMemoryKinds.filter(kind => !existingMemorySet.has(kind));
  const removedMemoryKinds = existingMemoryKinds.filter(kind => !selectedMemorySet.has(kind));
  const addedPills = [
    ...addedScopes.map(scope => `+ ${formatOAuthScopeLabel(scope)}`),
    ...addedMemoryKinds.map(kind => `+ Memory: ${MEMORY_KIND_LABEL_MAP.get(kind) ?? kind}`),
  ];
  const removedPills = [
    ...removedScopes.map(scope => `- ${formatOAuthScopeLabel(scope)}`),
    ...removedMemoryKinds.map(kind => `- Memory: ${MEMORY_KIND_LABEL_MAP.get(kind) ?? kind}`),
  ];
  const hasChanges = addedPills.length > 0 || removedPills.length > 0;
  const { html: advancedHtml } = renderAdvancedPermissionsDetails({
    summaryLabel: 'Review &amp; customize permissions (Advanced)',
    open: Boolean(safeErr),
    checkedScopeSet,
    requestedScopeSet,
    existingScopeSet,
    isUpgrade: true,
    memoryScopes: effectiveMemoryScopes,
  });

  const addingRowHtml =
    addedPills.length || !hasChanges
      ? `<div class="change-row">
        <div class="change-label">Adding</div>
        <div class="pill-group">${
          addedPills.length
            ? addedPills.map(label => `<span class="change-pill is-new">${escapeHtml(label)}</span>`).join('')
            : `<span class="consent-hint">No new permissions requested — keeping your current access.</span>`
        }</div>
      </div>`
      : '';
  const removingRowHtml = removedPills.length
    ? `<div class="change-row">
        <div class="change-label">Removing</div>
        <div class="pill-group">${removedPills
          .map(label => `<span class="change-pill is-removed">${escapeHtml(label)}</span>`)
          .join('')}</div>
      </div>`
    : '';

  return renderOAuthPageShell({
    title: `Confirm updated access for ${safeName}`,
    bodyHtml: `<h1>Update ${safeName} access</h1>
    ${renderTrustRow({ safeOrigin, safeRedirectHost, walletVerified: true })}
    <p class="subtitle">Your existing ${safeName} connection has saved permissions. Nothing changes unless you click Continue.</p>
    ${renderLoopbackWarning(params.allLoopbackRedirects, safeRedirectHost)}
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
      ${addingRowHtml}${removingRowHtml ? `\n      ${removingRowHtml}` : ''}
    </section>
    <form id="confirm-upgrade-form" method="POST" action="/oauth/authorize/${safeTx}/verify">
      <input type="hidden" name="consent_submitted" value="1" />${safeConsentCsrf ? `\n      <input type="hidden" name="consent_csrf" value="${safeConsentCsrf}" />` : ''}
      ${advancedHtml}
      <div class="btn-row">
        <button class="btn" type="submit" name="decision" value="continue">Continue to ${safeName}</button>
        <button class="btn-secondary" type="submit" name="decision" value="decline">Keep current access</button>
      </div>
    </form>
    <p class="fine-print">You can revoke or change access anytime in Briand.</p>`,
  });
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
  scopesEdited?: boolean;
  memoryScopesEdited?: boolean;
  isUpgrade?: boolean;
  cspNonce: string;
  consentCsrf?: string;
  errorMessage?: string;
}): string {
  const safeName = escapeHtml(params.displayName);
  const safeTx = escapeHtml(params.transactionId);
  const safeConsentCsrf = params.consentCsrf ? escapeHtml(params.consentCsrf) : '';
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
  const { html: advancedHtml } = renderAdvancedPermissionsDetails({
    summaryLabel: 'Customize permissions (Advanced)',
    open: Boolean(safeErr),
    checkedScopeSet,
    requestedScopeSet,
    existingScopeSet,
    isUpgrade,
    memoryScopes: params.selectedMemoryScopes ?? params.existingMemoryScopes,
  });

  const initialMode = detectAccessMode(
    initialApprovedScopes,
    DEFAULT_CONSENT_OAUTH_SCOPES,
    READ_ONLY_CONSENT_OAUTH_SCOPES,
  );
  const summaryHtml = renderSummaryListItems(buildAccessSummaryItems(initialApprovedScopes, ACCESS_SUMMARY_CONFIG));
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

  const bodyHtml = `<h1>${isUpgrade ? `Update ${safeName} access` : `Connect ${safeName} to Briand`}</h1>
    ${renderTrustRow({ safeOrigin, safeRedirectHost })}
    <p class="subtitle">${
      isUpgrade
        ? `Updating permissions for your existing ${safeName} connection. Saved permissions and requested additions are pre-selected.`
        : `Everything stays in your Enbox wallet. ${safeName} only sees what you approve, and you can disconnect anytime.`
    }</p>
    ${renderLoopbackWarning(params.allLoopbackRedirects, safeRedirectHost)}
    ${safeErr ? `<div class="err" role="alert">${safeErr}</div>` : ''}

    <form id="verify-form" method="POST" action="/oauth/authorize/${safeTx}/verify">
      <input type="hidden" name="consent_submitted" value="1" />${safeConsentCsrf ? `\n      <input type="hidden" name="consent_csrf" value="${safeConsentCsrf}" />` : ''}
      <input type="hidden" name="consent_mode" value="${isUpgrade ? 'upgrade_prefilled' : 'initial'}" />
      <input type="hidden" name="scopes_edited" value="${params.scopesEdited ? '1' : '0'}" />
      <input type="hidden" name="memory_scopes_edited" value="${params.memoryScopesEdited ? '1' : '0'}" />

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
        ${advancedHtml}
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

    <p class="fine-print">Saves and new collections always ask for your approval in Briand first.</p>`;

  const scriptHtml = renderOAuthAuthorizeScript({
    safeNonce,
    transactionId: params.transactionId,
    displayName: params.displayName,
    walletUri: params.walletUri,
    popupWalletOrigin,
    popupWalletUrl,
    requestedScopes: params.requestedScopes,
    isUpgrade,
    approved,
    scopesEdited: Boolean(params.scopesEdited),
    memoryScopesEdited: Boolean(params.memoryScopesEdited),
    consentCsrf: params.consentCsrf,
  });

  return renderOAuthPageShell({
    title: isUpgrade ? `Update ${safeName} access` : `Connect ${safeName} to Briand`,
    bodyHtml,
    scriptHtml,
  });
}
