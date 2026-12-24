import { DEFAULT_CONSENT_OAUTH_SCOPES } from '../../wallet-oauth/connect-controller.js';
import { buildAuthorizeConsentScriptBlock } from './authorize-script-consent.js';
import { buildAuthorizePopupScriptBlock } from './authorize-script-popup.js';
import { safeInlineJson } from './layout.js';
import { ACCESS_SUMMARY_CONFIG, OAUTH_SCOPE_LABELS, READ_ONLY_CONSENT_OAUTH_SCOPES } from './scopes.js';

export function renderOAuthAuthorizeScript(params: {
  safeNonce: string;
  transactionId: string;
  displayName: string;
  walletUri?: string;
  popupWalletOrigin: string;
  popupWalletUrl: string;
  requestedScopes: readonly string[];
  isUpgrade: boolean;
  approved: boolean;
  scopesEdited?: boolean;
  memoryScopesEdited?: boolean;
  consentCsrf?: string;
}): string {
  return `<script nonce="${params.safeNonce}">
    (function() {
      var $ = function(id) { return document.getElementById(id); };
      var txId = ${safeInlineJson(params.transactionId)};
      var consentCsrf = ${safeInlineJson(params.consentCsrf ?? '')};
      var appName = ${safeInlineJson(params.displayName)};
      var walletUri = ${safeInlineJson(params.walletUri ?? '')};
      var popupWalletOrigin = ${safeInlineJson(params.popupWalletOrigin)};
      var popupWalletUrl = ${safeInlineJson(params.popupWalletUrl)};
      var requestedScopes = ${safeInlineJson(params.requestedScopes)};
      var scopeLabels = ${safeInlineJson(OAUTH_SCOPE_LABELS)};
      var recommendedScopes = ${safeInlineJson([...DEFAULT_CONSENT_OAUTH_SCOPES])};
      var readOnlyScopes = ${safeInlineJson([...READ_ONLY_CONSENT_OAUTH_SCOPES])};
      var summaryConfig = ${safeInlineJson(ACCESS_SUMMARY_CONFIG)};
      var isUpgradePage = ${params.isUpgrade ? 'true' : 'false'};
      var actionCard = $('action-card');
      var openBtn = $('open-wallet-btn');
      var reopenBtn = $('reopen-wallet-btn');
      var reopenPopupBtn = $('reopen-popup-btn');
      var symbolsPopupBtn = $('symbols-popup-btn');
      var copyBtn = $('copy-wallet-btn');
      var copyPopupFallbackBtn = $('copy-popup-fallback-btn');
      var copyFallbackBtn = $('copy-wallet-fallback-btn');
      var popupStatusEl = $('popup-status');
      var popupBlockedNote = $('popup-blocked-note');
      var popupClosedNote = $('popup-closed-note');
      var statusEl = $('wallet-status');
      var verifiedText = $('verified-text');
      var terminalPill = $('terminal-pill');
      var terminalText = $('terminal-text');
      var symbolsEl = $('verify-symbols');
      var formEl = $('verify-form');
      var submitBtn = $('connect-submit-btn');
      var advancedEl = $('advanced-permissions');
      var summaryListEl = $('access-summary-list');
      var optInHintEl = $('requested-optin-hint');
      var modeBadgeEl = $('access-mode-badge');
      var presetBtns = document.querySelectorAll('.preset-btn');
      var ready = ${params.approved ? 'true' : 'false'};
      var upgradePrefilled = ${params.isUpgrade ? 'true' : 'false'};
      var scopesEdited = ${params.scopesEdited ? 'true' : 'false'};
      var memoryScopesEdited = ${params.memoryScopesEdited ? 'true' : 'false'};
      var submitted = false;
      var popupWin = null, popupHelloTimer = null, popupClosedTimer = null, popupGraceTimer = null;
      var popupLoaded = false, popupSettled = false, popupMsgHandler = null, popupSessionId = 0;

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

      function setPill(el, text, cls) {
        if (!el) return;
        el.hidden = false;
        el.className = cls || 'status-pill';
        el.textContent = text;
      }

      function openCenteredPopup(url, target, extra) {
        var w = 500, h = 700;
        var left = Math.max(0, Math.round((window.screenX || 0) + ((window.outerWidth || window.screen.width) - w) / 2));
        var top = Math.max(0, Math.round((window.screenY || 0) + ((window.outerHeight || window.screen.height) - h) / 2));
        var features = 'width=' + w + ',height=' + h + ',left=' + left + ',top=' + top + (extra ? ',' + extra : '');
        try { return window.open(url, target, features); } catch (e) { return null; }
      }
${buildAuthorizeConsentScriptBlock()}
${buildAuthorizePopupScriptBlock()}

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
        if (!ready) setPill(statusEl, 'Waiting for approval in Enbox Wallet…');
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
        if (!ready) setPill(statusEl, 'Waiting for Enbox Wallet…');
        if (openCenteredPopup(walletUri, 'enbox_wallet_oauth')) ev.preventDefault();
      }

      function copyWalletLink(btn, idleText) {
        if (!walletUri || !btn) return;
        var targetStatus = (actionCard && actionCard.dataset.stage === 'popup' && popupStatusEl) ? popupStatusEl : statusEl;
        function markCopied() {
          btn.textContent = 'Copied link';
          if (!ready) setPill(targetStatus, 'Open the link in your wallet browser to continue…');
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
            if (ok) { markCopied(); return; }
          } catch (e) {}
          if (!ready) setPill(targetStatus, 'Could not copy automatically — right-click the wallet link to copy it.', 'status-pill is-denied');
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(walletUri).then(markCopied).catch(fallbackCopy);
        } else {
          fallbackCopy();
        }
      }

      if (openBtn) openBtn.addEventListener('click', popupWalletUrl ? startSameBrowserPopup : openRelayPopup);
      if (reopenPopupBtn) reopenPopupBtn.addEventListener('click', startSameBrowserPopup);
      if (symbolsPopupBtn) symbolsPopupBtn.addEventListener('click', startSameBrowserPopup);
      if (reopenBtn) reopenBtn.addEventListener('click', openRelayPopup);
      var copyPairs = [[copyBtn, 'Copy wallet link'], [copyPopupFallbackBtn, 'Copy wallet link'], [copyFallbackBtn, 'Copy link']];
      for (var ci = 0; ci < copyPairs.length; ci++) {
        (function(b, lbl) { if (b) b.addEventListener('click', function() { copyWalletLink(b, lbl); }); })(copyPairs[ci][0], copyPairs[ci][1]);
      }

      if (formEl) {
        formEl.addEventListener('submit', function() {
          submitted = true;
          if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Connecting…'; }
        });
      }

      window.addEventListener('pagehide', function() { cleanupPopup(false); });

      var pollTimer = null, pollInFlight = false;
      function stopPoll() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }
      function pollStatusOnce() {
        if (ready || pollInFlight) return;
        pollInFlight = true;
        fetch('/oauth/authorize/' + encodeURIComponent(txId) + '/status')
          .then(function(r) { return r.ok ? r.json() : null; })
          .then(function(data) {
            if (!data) return;
            if (Array.isArray(data.verification_symbols) && data.verification_symbols.length === 3 && !ready) {
              renderSymbols(data.verification_symbols);
            }
            if (data.has_wallet_response && !ready) {
              ready = true;
              stopPoll();
              cleanupPopup(false);
              setStage('verified');
              if (data.is_upgrade && Array.isArray(data.prefill_scopes) && !upgradePrefilled && !scopesEdited && !memoryScopesEdited) {
                if (applyUpgradePrefill(data.prefill_scopes, data.existing_memory_scopes)) {
                  if (advancedEl) advancedEl.open = true;
                  if (verifiedText) verifiedText.textContent = 'Review the updated permissions above, then continue to ' + appName + '.';
                  if (submitBtn) { submitBtn.hidden = false; submitBtn.disabled = false; }
                  return;
                }
              }
              if (verifiedText) verifiedText.textContent = 'Approved in Enbox Wallet — connecting to ' + appName + '…';
              submitCompletion();
            } else if (data.status === 'cancelled' || data.status === 'failed') {
              stopPoll();
              showTerminal('Request cancelled', 'Cancelled in Enbox Wallet. Close this tab and try again from ' + appName + '.');
            } else if (data.status === 'expired' || data.status === 'exhausted') {
              stopPoll();
              showTerminal('Request expired', 'This sign-in link expired. Close this tab and start again from ' + appName + '.');
            } else if (data.status === 'completed') {
              stopPoll();
            }
          })
          .catch(function() {})
          .finally(function() { pollInFlight = false; });
      }

      if (!ready) pollTimer = setInterval(pollStatusOnce, 1200);
    })();
  </script>`;
}
