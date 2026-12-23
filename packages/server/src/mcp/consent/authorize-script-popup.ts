/** Inline JS block managing the same-browser `enbox-connect-*` popup postMessage handshake. */
export function buildAuthorizePopupScriptBlock(): string {
  return `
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
              headers: consentCsrf
                ? { 'Content-Type': 'application/json', 'X-Briand-Consent-Csrf': consentCsrf }
                : { 'Content-Type': 'application/json' },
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
              headers: consentCsrf
                ? { 'Content-Type': 'application/json', 'X-Briand-Consent-Csrf': consentCsrf }
                : { 'Content-Type': 'application/json' },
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
      }`;
}
