import { accessModeLabel, buildAccessSummaryItems, detectAccessMode, sameScopeSet } from './scopes.js';

/** Inline JS block that synchronizes permission presets, checkboxes, summaries, and upgrade prefills. */
export function buildAuthorizeConsentScriptBlock(): string {
  return `
      function currentScopes() {
        if (!formEl) return [];
        var out = [];
        var boxes = formEl.querySelectorAll('input[name="approved_scopes"]');
        for (var i = 0; i < boxes.length; i++) {
          if (boxes[i].checked) out.push(boxes[i].value);
        }
        return out;
      }

      ${sameScopeSet.toString()}
      ${detectAccessMode.toString()}
      ${accessModeLabel.toString()}
      ${buildAccessSummaryItems.toString()}

      function refreshSummary() {
        var scopes = currentScopes();
        var mode = detectAccessMode(scopes, recommendedScopes, readOnlyScopes);
        if (modeBadgeEl) {
          modeBadgeEl.textContent = accessModeLabel(mode);
        }
        for (var p = 0; p < presetBtns.length; p++) {
          var key = presetBtns[p].getAttribute('data-preset');
          presetBtns[p].setAttribute('aria-pressed', key === mode ? 'true' : 'false');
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
        var consentModeInput = formEl.querySelector('input[name="consent_mode"]');
        if (consentModeInput) consentModeInput.value = 'upgrade_prefilled';
        refreshSummary();
        return changed;
      }`;
}
