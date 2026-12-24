import { accessModeLabel, buildAccessSummaryItems, detectAccessMode, sameScopeSet } from './scopes.js';

/** Inline JS block that synchronizes permission presets, checkboxes, summaries, and upgrade prefills. */
export function buildAuthorizeConsentScriptBlock(): string {
  return `
      function currentScopes() {
        if (!formEl) return [];
        var out = [];
        var boxes = formEl.querySelectorAll('input[name="approved_scopes"]');
        for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) out.push(boxes[i].value);
        return out;
      }

      ${sameScopeSet.toString()}
      ${detectAccessMode.toString()}
      ${accessModeLabel.toString()}
      ${buildAccessSummaryItems.toString()}

      function refreshSummary() {
        var scopes = currentScopes();
        var mode = detectAccessMode(scopes, recommendedScopes, readOnlyScopes);
        if (modeBadgeEl) modeBadgeEl.textContent = accessModeLabel(mode);
        for (var p = 0; p < presetBtns.length; p++) {
          presetBtns[p].setAttribute('aria-pressed', presetBtns[p].getAttribute('data-preset') === mode ? 'true' : 'false');
        }
        if (!summaryListEl) return;
        summaryListEl.textContent = '';
        var items = buildAccessSummaryItems(scopes, summaryConfig);
        for (var i = 0; i < items.length; i++) {
          var li = document.createElement('li');
          li.className = 'summary-item' + (items[i].tone === 'warn' ? ' is-warn' : '');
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
            if (!checkedMap[reqScope]) missingReq.push('“' + (scopeLabels[reqScope] || reqScope) + '”');
          }
          optInHintEl.hidden = missingReq.length === 0;
          if (missingReq.length > 0) {
            optInHintEl.textContent = appName + ' also requested ' + missingReq.join(', ') + ' — enable below if you want.';
          }
        }
      }

      function markEdited(name) {
        if (!formEl) return;
        var input = formEl.querySelector('input[name="' + name + '"]');
        if (input) input.value = '1';
      }

      for (var b = 0; b < presetBtns.length; b++) {
        presetBtns[b].addEventListener('click', function() {
          if (!formEl) return;
          var targetScopes = this.getAttribute('data-preset') === 'readonly' ? readOnlyScopes : recommendedScopes;
          var map = {};
          for (var i = 0; i < targetScopes.length; i++) map[targetScopes[i]] = true;
          var boxes = formEl.querySelectorAll('input[name="approved_scopes"]');
          for (var j = 0; j < boxes.length; j++) boxes[j].checked = Boolean(map[boxes[j].value]);
          scopesEdited = true;
          markEdited('scopes_edited');
          refreshSummary();
        });
      }

      if (formEl) {
        formEl.addEventListener('change', function(e) {
          var target = e && e.target;
          if (!target || (target.name !== 'approved_scopes' && target.name !== 'allowed_memory_scopes')) return;
          if (target.name === 'approved_scopes') {
            scopesEdited = true;
            markEdited('scopes_edited');
            if (target.value === 'apps:publish' && target.checked) {
              var manageBox = formEl.querySelector('input[name="approved_scopes"][value="apps:manage"]');
              if (manageBox) manageBox.checked = true;
            } else if (target.value === 'apps:manage' && !target.checked) {
              var publishBox = formEl.querySelector('input[name="approved_scopes"][value="apps:publish"]');
              if (publishBox) publishBox.checked = false;
            }
            refreshSummary();
          } else if (target.name === 'allowed_memory_scopes') {
            memoryScopesEdited = true;
            markEdited('memory_scopes_edited');
          }
        });
      }

      function applyUpgradePrefill(prefillScopes, memScopes) {
        if (!formEl || !Array.isArray(prefillScopes)) return false;
        var changed = false;
        var syncBoxes = function(name, vals, wildcard) {
          var map = {};
          for (var i = 0; i < vals.length; i++) map[vals[i]] = true;
          var boxes = formEl.querySelectorAll('input[name="' + name + '"]');
          for (var j = 0; j < boxes.length; j++) {
            var next = Boolean((wildcard && map['*']) || map[boxes[j].value]);
            if (boxes[j].checked !== next) { boxes[j].checked = next; changed = true; }
          }
        };
        syncBoxes('approved_scopes', prefillScopes, false);
        if (Array.isArray(memScopes)) syncBoxes('allowed_memory_scopes', memScopes, true);
        upgradePrefilled = true;
        var consentModeInput = formEl.querySelector('input[name="consent_mode"]');
        if (consentModeInput) consentModeInput.value = 'upgrade_prefilled';
        refreshSummary();
        return changed;
      }`;
}
