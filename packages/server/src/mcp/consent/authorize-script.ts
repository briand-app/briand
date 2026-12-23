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
  consentCsrf?: string;
}): string {
  return `<script nonce="${params.safeNonce}">
    (function() {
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
      var ready = ${params.approved ? 'true' : 'false'};
      var upgradePrefilled = ${params.isUpgrade ? 'true' : 'false'};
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
      var pollInFlight = false;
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
          .catch(function() {})
          .finally(function() { pollInFlight = false; });
      }

      if (!ready) {
        pollTimer = setInterval(pollStatusOnce, 1200);
      }
    })();
  </script>`;
}
