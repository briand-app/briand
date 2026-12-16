import type { Page } from 'playwright-core';
import type {
  AppRuntimeCheck,
  AppRuntimeCheckExpectation,
  AppRuntimeCheckResult,
  AppRuntimeCheckStep,
  AppRuntimeClickRole,
  AppRuntimeElementRole,
} from '@briand/shared/app-artifacts';
import { isRecord } from '@briand/shared/record-schema';

const DISPLAY_FIELD_KEYS = new Set([
  'title',
  'name',
  'headline',
  'label',
  'symbol',
  'displayName',
  'fullName',
  'firstName',
  'lastName',
  'venue',
  'location',
  'placeName',
  'summary',
  'merchant',
  'category',
  'company',
  'author',
  'city',
  'topic',
]);

const SKIP_TOKEN_PATTERNS = [
  /^\d{4}-\d{2}-\d{2}/,
  /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i,
  /^https?:\/\//i,
  /^did:/i,
  /^-?\d+(?:\.\d+)?$/,
];

const SUBMIT_LABEL_PATTERN = /\b(save|submit|create|add|update|log|record|confirm|done|apply|post|send)\b/i;

function isUsableDisplayToken(raw: string): boolean {
  const value = raw.replace(/\s+/g, ' ').trim();
  if (value.length < 2 || value.length > 80) return false;
  return !SKIP_TOKEN_PATTERNS.some(pattern => pattern.test(value));
}

function collectDisplayTokensFromObject(obj: Record<string, unknown>, out: Set<string>, depth = 0): void {
  if (depth > 2 || out.size >= 40) return;
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'string') {
      if (DISPLAY_FIELD_KEYS.has(key) && isUsableDisplayToken(value)) {
        const clean = value.replace(/\s+/g, ' ').trim();
        out.add(clean);
        // For comma-separated locations (e.g. "Downtown Arts District, 200 E Flagler St, Miami, FL"),
        // also accept the leading venue/place name when displayed without the street suffix.
        const commaIdx = clean.indexOf(',');
        if (commaIdx >= 3) {
          const lead = clean.slice(0, commaIdx).trim();
          if (isUsableDisplayToken(lead)) out.add(lead);
        }
      }
    } else if (isRecord(value)) {
      collectDisplayTokensFromObject(value, out, depth + 1);
    }
  }
}

export function extractFixtureDisplayTokens(fixturesObj: unknown): { tokens: string[]; recordCount: number } {
  if (!isRecord(fixturesObj)) return { tokens: [], recordCount: 0 };
  const tokens = new Set<string>();
  let recordCount = 0;

  for (const rows of Object.values(fixturesObj)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!isRecord(row)) continue;
      recordCount += 1;
      if (isRecord(row.data)) {
        collectDisplayTokensFromObject(row.data, tokens, 0);
      }
    }
  }

  return { tokens: [...tokens], recordCount };
}

export async function collectWorkspaceSnapshot(page: Page): Promise<{
  text: string;
  fingerprint: string;
  visibleAlerts: string[];
  visibleMaps: number;
  nonCollapsedMaps: number;
  markerCount: number;
}> {
  return page.evaluate(() => {
    const app = document.getElementById('app');
    const visibleRoot = app && !app.hidden ? app : null;

    const textParts: string[] = [];
    const stateParts: string[] = [];
    const visibleAlerts: string[] = [];

    if (visibleRoot) {
      const baseText = (visibleRoot.innerText || visibleRoot.textContent || '').replace(/\s+/g, ' ').trim();
      if (baseText) textParts.push(baseText);

      for (const el of Array.from(visibleRoot.querySelectorAll<HTMLElement>('[aria-label], [title], input, textarea, select'))) {
        if (el.closest('#runtime-dock') || el.closest('[hidden]')) continue;
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;

        const aria = el.getAttribute('aria-label');
        if (aria) textParts.push(aria);
        const title = el.getAttribute('title');
        if (title) textParts.push(title);
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          if (el.value) stateParts.push(`val:${el.value.slice(0, 48)}`);
          if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
            stateParts.push(`${el.name || el.id || 'chk'}:${el.checked ? '1' : '0'}`);
          }
        } else if (el instanceof HTMLSelectElement) {
          stateParts.push(`sel:${el.value}`);
        }
      }

      for (const ctrl of Array.from(visibleRoot.querySelectorAll<HTMLElement>('[aria-selected], [aria-pressed], [aria-checked], [aria-expanded], dialog[open], [role="dialog"], form'))) {
        if (ctrl.closest('#runtime-dock') || ctrl.closest('[hidden]')) continue;
        const style = getComputedStyle(ctrl);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
        const rect = ctrl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;

        const tag = ctrl.tagName.toLowerCase();
        const role = ctrl.getAttribute('role') || tag;
        const label = (ctrl.getAttribute('aria-label') || ctrl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 32);
        const flags = [
          ctrl.getAttribute('aria-selected'),
          ctrl.getAttribute('aria-pressed'),
          ctrl.getAttribute('aria-checked'),
          ctrl.getAttribute('aria-expanded'),
        ].filter(Boolean).join(',');
        stateParts.push(`${role}:${label}:${flags}`);
      }

      for (const alertEl of Array.from(visibleRoot.querySelectorAll<HTMLElement>('[role="alert"]'))) {
        if (alertEl.closest('#runtime-dock') || alertEl.closest('[hidden]')) continue;
        const style = getComputedStyle(alertEl);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
        const rect = alertEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const msg = (alertEl.innerText || alertEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        if (msg) visibleAlerts.push(msg);
      }
    }

    let visibleMaps = 0;
    let nonCollapsedMaps = 0;
    let markerCount = 0;
    for (const mapEl of Array.from(document.querySelectorAll<HTMLElement>('.leaflet-container'))) {
      if (mapEl.closest('[hidden]')) continue;
      const style = getComputedStyle(mapEl);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      visibleMaps += 1;
      const rect = mapEl.getBoundingClientRect();
      if (rect.width >= 80 && rect.height >= 80) {
        nonCollapsedMaps += 1;
        markerCount += mapEl.querySelectorAll(
          '.leaflet-marker-pane > *, .leaflet-overlay-pane path, .leaflet-overlay-pane circle, .leaflet-overlay-pane rect, .leaflet-overlay-pane polygon, .leaflet-overlay-pane .leaflet-interactive, .leaflet-overlay-pane canvas',
        ).length;
      }
    }

    const text = textParts.join(' ').replace(/\s+/g, ' ').trim();
    const fingerprint = `${text} || states:${stateParts.join('|')} || maps:${nonCollapsedMaps}:${markerCount}`;
    return { text, fingerprint, visibleAlerts, visibleMaps, nonCollapsedMaps, markerCount };
  });
}

type ResolveMode = 'click' | 'fill' | 'select' | 'toggle' | 'element';

interface ResolvedTarget {
  found: boolean;
  tagName?: string;
  inputType?: string;
  isSubmit?: boolean;
  matchedLabel?: string;
  available: string[];
}

const TARGET_ATTR = 'data-briand-verify-target';

async function markMatchingTarget(
  page: Page,
  mode: ResolveMode,
  target: string,
  token: string,
  role?: AppRuntimeClickRole | AppRuntimeElementRole,
): Promise<ResolvedTarget> {
  return page.evaluate(({ mode: resolveMode, needle, markerToken, requestedRole, attr }) => {
    for (const prev of Array.from(document.querySelectorAll(`[${attr}]`))) {
      prev.removeAttribute(attr);
    }

    const app = document.getElementById('app');
    if (!app || app.hidden) return { found: false, available: [] };

    const needleNorm = needle.toLowerCase().replace(/\s+/g, ' ').trim();
    const needleWords = needleNorm.split(/[^a-z0-9]+/).filter(w => w.length >= 2);

    let selector: string;
    if (resolveMode === 'click') {
      selector = 'button, [role="tab"], [role="button"], [role="menuitem"], a, summary, input[type="submit"], input[type="button"], [role="switch"], [role="checkbox"], input[type="checkbox"], input[type="radio"]';
    } else if (resolveMode === 'fill') {
      selector = 'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea, select';
    } else if (resolveMode === 'select') {
      selector = 'select, [role="combobox"]';
    } else if (resolveMode === 'toggle') {
      selector = 'input[type="checkbox"], input[type="radio"], [role="switch"], [role="checkbox"], button[aria-pressed], button';
    } else {
      selector = 'button, [role="tab"], [role="button"], [role="dialog"], dialog[open], form, h1, h2, h3, h4, [role="heading"], section, article, a, label';
    }

    const candidates: HTMLElement[] = [];
    for (const el of Array.from(app.querySelectorAll<HTMLElement>(selector))) {
      if (el.closest('#runtime-dock') || el.closest('[hidden]')) continue;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) continue;
      if ((el as HTMLButtonElement).disabled && resolveMode !== 'element') continue;
      if (el.getAttribute('aria-disabled') === 'true' && resolveMode !== 'element') continue;
      candidates.push(el);
    }

    const hasOpenModalOrForm = Boolean(app.querySelector('[role="dialog"], dialog[open], form'));
    const allLabels = Array.from(app.querySelectorAll<HTMLLabelElement>('label[for]'));
    const available: string[] = [];
    const seenAvailable = new Set<string>();
    let best: { el: HTMLElement; score: number; label: string } | undefined;

    for (const el of candidates) {
      const parts: string[] = [];
      const ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel) parts.push(ariaLabel);
      const labelledBy = el.getAttribute('aria-labelledby');
      if (labelledBy) {
        for (const id of labelledBy.split(/\s+/)) {
          const ref = document.getElementById(id);
          if (ref?.textContent) parts.push(ref.textContent);
        }
      }
      if (el.id) {
        for (const lbl of allLabels) {
          if (lbl.htmlFor === el.id && lbl.textContent) parts.push(lbl.textContent);
        }
      }
      const wrappingLabel = el.closest('label');
      if (wrappingLabel) {
        const clone = wrappingLabel.cloneNode(true) as HTMLElement;
        for (const child of Array.from(clone.querySelectorAll('input, textarea, select, button'))) {
          child.remove();
        }
        if (clone.textContent) parts.push(clone.textContent);
      }
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        if (el.placeholder) parts.push(el.placeholder);
        if (el.name) parts.push(el.name);
        if (el instanceof HTMLInputElement && (el.type === 'submit' || el.type === 'button') && el.value) {
          parts.push(el.value);
        }
      } else if (el instanceof HTMLSelectElement) {
        if (el.name) parts.push(el.name);
      } else {
        const text = el.innerText || el.textContent || '';
        if (text) parts.push(text);
      }
      const title = el.getAttribute('title');
      if (title) parts.push(title);

      const cleanParts = parts.map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
      const primaryLabel = (cleanParts[0] || '').slice(0, 48);
      if (primaryLabel && !seenAvailable.has(primaryLabel.toLowerCase()) && available.length < 10) {
        seenAvailable.add(primaryLabel.toLowerCase());
        available.push(primaryLabel);
      }

      const segments = cleanParts.map(s => s.toLowerCase());
      if (!segments.length) continue;

      let matchScore = 0;
      for (const seg of segments) {
        if (seg === needleNorm) {
          matchScore = Math.max(matchScore, 100);
        } else if (seg.startsWith(needleNorm) || needleNorm.startsWith(seg)) {
          matchScore = Math.max(matchScore, 80);
        } else if (seg.includes(needleNorm)) {
          matchScore = Math.max(matchScore, 70);
        } else if (needleNorm.length >= 4 && needleNorm.includes(seg) && seg.length >= 3) {
          matchScore = Math.max(matchScore, 55);
        } else if (needleWords.length > 0) {
          const segWords = seg.split(/[^a-z0-9]+/).filter(w => w.length >= 2);
          let overlap = 0;
          for (const w of needleWords) {
            if (segWords.some(sw => sw === w || sw.startsWith(w) || w.startsWith(sw))) overlap += 1;
          }
          if (overlap === needleWords.length) {
            matchScore = Math.max(matchScore, 65);
          } else if (overlap > 0 && overlap / needleWords.length >= 0.5 && needleWords.length >= 2) {
            matchScore = Math.max(matchScore, 40);
          }
        }
      }

      if (matchScore === 0) continue;

      let bonus = 0;
      if (requestedRole && requestedRole !== 'any') {
        const explicit = el.getAttribute('role')?.toLowerCase();
        const tag = el.tagName.toLowerCase();
        let matchesRole = explicit === requestedRole;
        if (!matchesRole) {
          if (requestedRole === 'button') {
            matchesRole = tag === 'button' || (tag === 'input' && ['submit', 'button'].includes((el as HTMLInputElement).type));
          } else if (requestedRole === 'tab') {
            matchesRole = tag === 'button' && (el.hasAttribute('aria-selected') || el.hasAttribute('aria-pressed') || Boolean(el.closest('nav, header, [role="tablist"]')));
          } else if (requestedRole === 'link') {
            matchesRole = tag === 'a';
          } else if (requestedRole === 'checkbox') {
            matchesRole = tag === 'input' && (el as HTMLInputElement).type === 'checkbox';
          } else if (requestedRole === 'radio') {
            matchesRole = tag === 'input' && (el as HTMLInputElement).type === 'radio';
          } else if (requestedRole === 'dialog') {
            matchesRole = tag === 'dialog';
          } else if (requestedRole === 'form') {
            matchesRole = tag === 'form';
          } else if (requestedRole === 'heading') {
            matchesRole = /^h[1-6]$/.test(tag);
          }
        }
        bonus += matchesRole ? 18 : -6;
      }
      const inFormOrDialog = Boolean(el.closest('[role="dialog"], dialog[open], form'));
      if (hasOpenModalOrForm && inFormOrDialog) {
        bonus += 12;
      }
      const isSubmitBtn =
        (el.tagName === 'BUTTON' && ((el as HTMLButtonElement).type === 'submit' || (el.getAttribute('type') === null && Boolean(el.closest('form'))))) ||
        (el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'submit');
      if (resolveMode === 'click' && isSubmitBtn && inFormOrDialog) {
        bonus += 8;
      }

      const total = matchScore + bonus;
      if (!best || total > best.score) {
        best = { el, score: total, label: cleanParts[0] || needle };
      }
    }

    if (!best || best.score < 38) {
      return { found: false, available };
    }

    best.el.setAttribute(attr, markerToken);
    const tagName = best.el.tagName.toLowerCase();
    const inputType = best.el instanceof HTMLInputElement ? best.el.type.toLowerCase() : undefined;
    const isSubmit =
      (tagName === 'button' && ((best.el as HTMLButtonElement).type === 'submit' || (best.el.getAttribute('type') === null && Boolean(best.el.closest('form'))))) ||
      (tagName === 'input' && inputType === 'submit');

    return {
      found: true,
      tagName,
      ...(inputType ? { inputType } : {}),
      isSubmit,
      matchedLabel: best.label.slice(0, 60),
      available,
    };
  }, { mode, needle: target, markerToken: token, requestedRole: role, attr: TARGET_ATTR });
}

async function clearTargetMarker(page: Page, token: string): Promise<void> {
  await page.evaluate(({ attr, markerToken }) => {
    const el = document.querySelector(`[${attr}="${markerToken}"]`);
    el?.removeAttribute(attr);
  }, { attr: TARGET_ATTR, markerToken: token }).catch(() => {});
}

function normalizeInputValue(rawValue: string, inputType?: string): string {
  if (inputType === 'number') {
    const cleaned = rawValue.replace(/[$,\s]/g, '');
    if (/^-?\d*(?:\.\d+)?$/.test(cleaned) && cleaned.length > 0) return cleaned;
  }
  if (inputType === 'date') {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(rawValue.trim());
    if (match) return match[1]!;
  }
  if (inputType === 'datetime-local') {
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})/.exec(rawValue.trim());
    if (match) return match[1]!;
  }
  return rawValue;
}

async function selectMatchingOption(page: Page, token: string, value: string): Promise<{ ok: boolean; available: string[] }> {
  const match = await page.evaluate(({ attr, markerToken, desired }) => {
    const el = document.querySelector(`[${attr}="${markerToken}"]`);
    if (!(el instanceof HTMLSelectElement)) return { ok: false, available: [] as string[] };
    const needle = desired.toLowerCase().replace(/\s+/g, ' ').trim();
    const options = Array.from(el.options).filter(opt => !opt.disabled);
    const available = options.map(opt => (opt.textContent || opt.value).trim()).filter(Boolean).slice(0, 10);
    const exact =
      options.find(opt => opt.value.toLowerCase().replace(/\s+/g, ' ').trim() === needle) ??
      options.find(opt => (opt.textContent || '').toLowerCase().replace(/\s+/g, ' ').trim() === needle) ??
      options.find(opt => (opt.textContent || '').toLowerCase().replace(/\s+/g, ' ').trim().includes(needle) || opt.value.toLowerCase().replace(/\s+/g, ' ').trim().includes(needle));
    if (!exact) return { ok: false, available };
    return { ok: true, optionValue: exact.value, available };
  }, { attr: TARGET_ATTR, markerToken: token, desired: value });

  if (!match.ok || match.optionValue === undefined) {
    return { ok: false, available: match.available };
  }
  await page.locator(`[${TARGET_ATTR}="${token}"]`).selectOption(match.optionValue, { timeout: 3000 });
  return { ok: true, available: match.available };
}

function formatAvailableHint(kind: string, available: string[]): string {
  if (!available.length) return `No visible ${kind} were rendered inside #app.`;
  return `Visible ${kind}: ${available.map(item => `"${item}"`).join(', ')}.`;
}

async function runSingleStep(page: Page, step: AppRuntimeCheckStep, stepIndex: number): Promise<string | undefined> {
  const token = `s${stepIndex}-${Math.random().toString(36).slice(2, 8)}`;
  const mode: ResolveMode = step.action;
  const role = step.action === 'click' ? step.role : undefined;

  let resolved = await markMatchingTarget(page, mode, step.target, token, role);
  if (!resolved.found) {
    await page.waitForTimeout(250);
    resolved = await markMatchingTarget(page, mode, step.target, token, role);
  }
  if (!resolved.found) {
    const kind = mode === 'fill' ? 'inputs' : mode === 'select' ? 'dropdowns' : 'controls';
    return `Step ${stepIndex + 1} (${step.action} "${step.target}") could not find a matching visible element. ${formatAvailableHint(kind, resolved.available)}`;
  }

  const locator = page.locator(`[${TARGET_ATTR}="${token}"]`);
  try {
    if (step.action === 'click') {
      await locator.click({ timeout: 3000 });
      const looksLikeSubmit = Boolean(resolved.isSubmit || SUBMIT_LABEL_PATTERN.test(step.target));
      await page.waitForTimeout(looksLikeSubmit ? 550 : 350);
    } else if (step.action === 'fill') {
      if (resolved.tagName === 'select') {
        const selected = await selectMatchingOption(page, token, step.value);
        if (!selected.ok) {
          return `Step ${stepIndex + 1} (fill/select "${step.target}" = "${step.value}") found dropdown "${resolved.matchedLabel}" but no option matched "${step.value}". ${formatAvailableHint('options', selected.available)}`;
        }
        await page.waitForTimeout(180);
      } else {
        const val = normalizeInputValue(step.value, resolved.inputType);
        await locator.fill(val, { timeout: 3000 });
        await page.waitForTimeout(140);
      }
    } else if (step.action === 'select') {
      if (resolved.tagName === 'select') {
        const selected = await selectMatchingOption(page, token, step.value);
        if (!selected.ok) {
          return `Step ${stepIndex + 1} (select "${step.target}" = "${step.value}") found dropdown "${resolved.matchedLabel}" but no option matched "${step.value}". ${formatAvailableHint('options', selected.available)}`;
        }
      } else {
        await locator.click({ timeout: 3000 });
      }
      await page.waitForTimeout(200);
    } else if (step.action === 'toggle') {
      await locator.click({ timeout: 3000 });
      await page.waitForTimeout(250);
    }
    return undefined;
  } catch (error) {
    const msg = error instanceof Error ? error.message.split('\n')[0] : String(error);
    return `Step ${stepIndex + 1} (${step.action} "${step.target}") failed to interact with "${resolved.matchedLabel ?? step.target}": ${msg.slice(0, 220)}`;
  } finally {
    await clearTargetMarker(page, token);
  }
}

async function evaluateExpectation(
  page: Page,
  exp: AppRuntimeCheckExpectation,
  beforeFingerprint: string,
  sawIntermediateDomChange: boolean,
): Promise<string | undefined> {
  if (exp.kind === 'text_visible') {
    const needle = exp.text.toLowerCase();
    for (let attempt = 0; attempt < 6; attempt++) {
      const snap = await collectWorkspaceSnapshot(page);
      if (snap.text.toLowerCase().includes(needle)) return undefined;
      if (snap.visibleAlerts.length > 0 && attempt >= 2) {
        return `Expected text "${exp.text}" to appear, but it was not rendered (visible alert: "${snap.visibleAlerts[0]}").`;
      }
      await page.waitForTimeout(200);
    }
    const finalSnap = await collectWorkspaceSnapshot(page);
    const alertSuffix = finalSnap.visibleAlerts.length ? ` Visible alert: "${finalSnap.visibleAlerts[0]}".` : '';
    return `Expected text "${exp.text}" to be visible in #app after completing the flow, but it was not found.${alertSuffix}`;
  }

  if (exp.kind === 'text_absent') {
    const needle = exp.text.toLowerCase();
    const snap = await collectWorkspaceSnapshot(page);
    if (snap.text.toLowerCase().includes(needle)) {
      return `Expected text "${exp.text}" to disappear or stay absent, but it is still visible in #app.`;
    }
    return undefined;
  }

  if (exp.kind === 'element_visible') {
    const token = `exp-${Math.random().toString(36).slice(2, 8)}`;
    try {
      let resolved = await markMatchingTarget(page, 'element', exp.target, token, exp.role);
      if (!resolved.found) {
        await page.waitForTimeout(300);
        resolved = await markMatchingTarget(page, 'element', exp.target, token, exp.role);
      }
      if (!resolved.found) {
        return `Expected element "${exp.target}"${exp.role ? ` (role: ${exp.role})` : ''} to be visible, but it was not found. ${formatAvailableHint('elements', resolved.available)}`;
      }
      return undefined;
    } finally {
      await clearTargetMarker(page, token);
    }
  }

  if (exp.kind === 'map_markers') {
    const minCount = exp.minCount ?? 1;
    let last = await collectWorkspaceSnapshot(page);
    for (let attempt = 0; attempt < 5; attempt++) {
      if (last.nonCollapsedMaps > 0 && last.markerCount >= minCount) return undefined;
      await page.waitForTimeout(250);
      last = await collectWorkspaceSnapshot(page);
    }
    if (last.visibleMaps === 0) {
      return `Expected a visible Leaflet map (.leaflet-container) with at least ${minCount} marker(s), but no visible map was rendered.`;
    }
    if (last.nonCollapsedMaps === 0) {
      return `Expected a non-collapsed Leaflet map with at least ${minCount} marker(s), but the visible map container has collapsed dimensions (<80x80px).`;
    }
    return `Expected at least ${minCount} map marker(s)/overlay feature(s) on the Leaflet map, but found ${last.markerCount}. Ensure saved coordinates (or offline-safe geocoding) plot L.divIcon or L.circleMarker pins onto the map.`;
  }

  if (exp.kind === 'dom_changed') {
    if (sawIntermediateDomChange) return undefined;
    const snap = await collectWorkspaceSnapshot(page);
    if (snap.fingerprint === beforeFingerprint) {
      return 'Expected the interaction to visibly update the UI (view, filter, state, or rendered records), but the rendered DOM did not change.';
    }
    return undefined;
  }

  if (exp.kind === 'no_alert_error') {
    const snap = await collectWorkspaceSnapshot(page);
    if (snap.visibleAlerts.length > 0) {
      return `Unexpected visible error alert rendered: "${snap.visibleAlerts[0]}".`;
    }
    const runtimeErr = await page.evaluate(() => {
      const dot = document.getElementById('runtime-dot');
      if (dot?.dataset.state !== 'error') return undefined;
      return (document.getElementById('runtime-status')?.textContent || document.getElementById('runtime-dock-status')?.textContent || 'Runtime error').trim();
    });
    if (runtimeErr) {
      return `Runtime error occurred during check: "${runtimeErr}".`;
    }
    return undefined;
  }

  return undefined;
}

export async function runAppIntentChecks(
  page: Page,
  baseUrl: string,
  checks: readonly AppRuntimeCheck[],
  options: {
    isTimedOut: () => boolean;
    waitForSettled: (page: Page, settleMs?: number) => Promise<void>;
    getUncaughtErrorCount: () => number;
    getLatestUncaughtError: () => string | undefined;
  },
): Promise<AppRuntimeCheckResult[]> {
  const results: AppRuntimeCheckResult[] = [];

  for (const check of checks) {
    if (options.isTimedOut()) break;

    try {
      await page.goto(`${baseUrl}/?demo=1`, { waitUntil: 'domcontentloaded', timeout: 10_000 });
      await options.waitForSettled(page, 400);
    } catch (error) {
      if (options.isTimedOut()) break;
      results.push({
        id: check.id,
        description: check.description,
        passed: false,
        detail: `Could not load demo mode for check: ${error instanceof Error ? error.message.slice(0, 180) : 'navigation failed'}`,
      });
      continue;
    }

    if (options.isTimedOut()) break;

    const beforeErrors = options.getUncaughtErrorCount();
    const beforeSnap = await collectWorkspaceSnapshot(page).catch(() => undefined);
    const beforeFingerprint = beforeSnap?.fingerprint ?? '';

    let failureDetail: string | undefined;
    const trackIntermediateDom = check.steps.length > 1 && check.expect.some(exp => exp.kind === 'dom_changed');
    let sawIntermediateDomChange = false;
    for (let i = 0; i < check.steps.length; i++) {
      if (options.isTimedOut()) break;
      const stepError = await runSingleStep(page, check.steps[i]!, i);
      if (stepError) {
        failureDetail = stepError;
        break;
      }
      if (options.getUncaughtErrorCount() > beforeErrors) {
        failureDetail = `Step ${i + 1} (${check.steps[i]!.action} "${check.steps[i]!.target}") triggered an uncaught exception: ${options.getLatestUncaughtError() ?? 'runtime error'}`;
        break;
      }
      if (trackIntermediateDom && !sawIntermediateDomChange && i < check.steps.length - 1) {
        const midSnap = await collectWorkspaceSnapshot(page).catch(() => undefined);
        if (midSnap && midSnap.fingerprint !== beforeFingerprint) {
          sawIntermediateDomChange = true;
        }
      }
    }

    if (!failureDetail && !options.isTimedOut()) {
      const orderedExpectations = [
        ...check.expect.filter(exp => exp.kind !== 'no_alert_error'),
        ...check.expect.filter(exp => exp.kind === 'no_alert_error'),
      ];
      for (const exp of orderedExpectations) {
        if (options.isTimedOut()) break;
        const expError = await evaluateExpectation(page, exp, beforeFingerprint, sawIntermediateDomChange);
        if (expError) {
          failureDetail = expError;
          break;
        }
      }
    }

    if (!failureDetail && options.getUncaughtErrorCount() > beforeErrors) {
      failureDetail = `Check triggered an uncaught exception: ${options.getLatestUncaughtError() ?? 'runtime error'}`;
    }

    if (options.isTimedOut()) break;

    results.push({
      id: check.id,
      description: check.description,
      passed: !failureDetail,
      ...(failureDetail ? { detail: failureDetail } : {}),
    });
  }

  return results;
}
