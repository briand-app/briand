/** Inline JS block managing the same-browser `enbox-connect-*` popup postMessage handshake. */
export function buildAuthorizePopupScriptBlock(): string {
  return `
      function clearPopupTimers() {
        if (popupHelloTimer) { clearInterval(popupHelloTimer); popupHelloTimer = null; }
        if (popupClosedTimer) { clearInterval(popupClosedTimer); popupClosedTimer = null; }
        if (popupGraceTimer) { clearTimeout(popupGraceTimer); popupGraceTimer = null; }
      }

      function cleanupPopup(closeWindow) {
        popupSessionId += 1;
        clearPopupTimers();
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

      function showPopupError(text, closeWin) {
        if (closeWin) cleanupPopup(true);
        setStage('open');
        if (popupClosedNote) { popupClosedNote.hidden = false; popupClosedNote.textContent = text; }
      }

      function postPopupJson(endpoint, body) {
        var headers = consentCsrf
          ? { 'Content-Type': 'application/json', 'X-Briand-Consent-Csrf': consentCsrf }
          : { 'Content-Type': 'application/json' };
        return fetch('/oauth/authorize/' + encodeURIComponent(txId) + '/' + endpoint, {
          method: 'POST',
          headers: headers,
          body: JSON.stringify(body),
        }).then(function(r) {
          return r.json().then(function(json) { return { ok: r.ok, body: json }; });
        });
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
            setPill(popupStatusEl, 'Connecting to Enbox Wallet…');
            var targetWin = popupWin;
            postPopupJson('popup-request', { walletEpk: msg.walletEpk, walletOrigin: msg.walletOrigin })
              .then(function(res) {
                if (session !== popupSessionId || popupSettled) return;
                if (!res.ok || !res.body || typeof res.body.jwe !== 'string') {
                  showPopupError((res.body && res.body.error_description) || 'Could not reach Enbox Wallet. Try again or copy the wallet link.', true);
                  return;
                }
                if (targetWin && !targetWin.closed) {
                  targetWin.postMessage({ type: DWEB_REQUEST, jwe: res.body.jwe }, popupWalletOrigin);
                }
                setPill(popupStatusEl, 'Approve in the Enbox Wallet window…');
              })
              .catch(function() {
                if (session !== popupSessionId || popupSettled) return;
                showPopupError('Could not reach Briand to prepare the wallet request. Please try again.', true);
              });
            return;
          }

          if (msg.type === DWEB_RESPONSE) {
            if (typeof msg.payload !== 'string') return;
            popupSettled = true;
            clearPopupTimers();
            var ackWin = popupWin;
            if (popupMsgHandler) { window.removeEventListener('message', popupMsgHandler); popupMsgHandler = null; }
            setPill(popupStatusEl, 'Verifying wallet approval…');
            postPopupJson('popup-response', { payload: msg.payload })
              .then(function(res) {
                if (session !== popupSessionId) return;
                if (!res.ok) {
                  showPopupError((res.body && res.body.error_description) || 'Could not verify wallet approval. Please try again.', false);
                  return;
                }
                if (res.body && res.body.denied) {
                  try { if (ackWin && !ackWin.closed) ackWin.close(); } catch (e) {}
                  showTerminal('Request cancelled', 'Cancelled in Enbox Wallet. Close this tab and try again from ' + appName + '.');
                  return;
                }
                try { if (ackWin && !ackWin.closed) ackWin.postMessage({ type: DWEB_ACK }, popupWalletOrigin); } catch (e) {}
                popupWin = null;
                pollStatusOnce();
              })
              .catch(function() {
                if (session !== popupSessionId) return;
                showPopupError('Could not finish verification. Please try again.', false);
              });
          }
        };

        popupMsgHandler = onMessage;
        window.addEventListener('message', onMessage);

        var opened = openCenteredPopup(popupWalletUrl, 'enbox-dweb-connect', 'menubar=no,toolbar=no,location=no,status=no');
        if (!opened) {
          cleanupPopup(false);
          setStage('open');
          if (popupBlockedNote) popupBlockedNote.hidden = false;
          return;
        }
        popupWin = opened;
        setStage('popup');
        setPill(popupStatusEl, 'Waiting for Enbox Wallet…');

        popupHelloTimer = setInterval(function() {
          if (session !== popupSessionId || popupSettled || popupLoaded || !popupWin || popupWin.closed) {
            if (popupHelloTimer) { clearInterval(popupHelloTimer); popupHelloTimer = null; }
            return;
          }
          try { popupWin.postMessage({ type: DWEB_HELLO }, popupWalletOrigin); } catch (e) {}
        }, 200);

        popupClosedTimer = setInterval(function() {
          if (session !== popupSessionId || popupSettled || !popupWin || !popupWin.closed) return;
          if (popupClosedTimer) { clearInterval(popupClosedTimer); popupClosedTimer = null; }
          if (!popupLoaded) {
            cleanupPopup(false);
            showPopupError('Wallet window closed before connecting. Click Open Enbox Wallet to try again.', false);
            return;
          }
          popupGraceTimer = setTimeout(function() {
            if (session !== popupSessionId || popupSettled) return;
            cleanupPopup(false);
            showPopupError('Wallet window closed before approving. Click Open Enbox Wallet to try again.', false);
          }, 1500);
        }, 500);
      }`;
}
