import type { Page } from 'playwright-core';
import type { AppRuntimeClickRole, AppRuntimeElementRole } from '@briand/shared/app-artifacts';

export const TARGET_ATTR = 'data-briand-verify-target';
export const SUBMIT_LABEL_PATTERN = /\b(save|submit|create|add|update|log|record|confirm|done|apply|post|send)\b/i;

export type ResolveMode = 'click' | 'fill' | 'select' | 'toggle' | 'element';

export interface ResolvedTarget {
  found: boolean;
  tagName?: string;
  inputType?: string;
  isSubmit?: boolean;
  matchedLabel?: string;
  available: string[];
}

export async function markMatchingTarget(
  page: Page,
  mode: ResolveMode,
  target: string,
  token: string,
  role?: AppRuntimeClickRole | AppRuntimeElementRole,
): Promise<ResolvedTarget> {
  return page.evaluate(
    ({ mode: resolveMode, needle, markerToken, requestedRole, attr }) => {
      for (const prev of Array.from(document.querySelectorAll(`[${attr}]`))) {
        prev.removeAttribute(attr);
      }

      const app = document.getElementById('app');
      if (!app || app.hidden) return { found: false, available: [] };

      const needleNorm = needle.toLowerCase().replace(/\s+/g, ' ').trim();
      const needleWords = needleNorm.split(/[^a-z0-9]+/).filter(w => w.length >= 2);

      let selector: string;
      if (resolveMode === 'click') {
        selector =
          'button, [role="tab"], [role="button"], [role="menuitem"], a, summary, input[type="submit"], input[type="button"], [role="switch"], [role="checkbox"], input[type="checkbox"], input[type="radio"]';
      } else if (resolveMode === 'fill') {
        selector =
          'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea, select';
      } else if (resolveMode === 'select') {
        selector = 'select, [role="combobox"]';
      } else if (resolveMode === 'toggle') {
        selector =
          'input[type="checkbox"], input[type="radio"], [role="switch"], [role="checkbox"], button[aria-pressed], button';
      } else {
        selector =
          'button, [role="tab"], [role="button"], [role="dialog"], dialog[open], form, h1, h2, h3, h4, [role="heading"], section, article, a, label';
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
              matchesRole =
                tag === 'button' || (tag === 'input' && ['submit', 'button'].includes((el as HTMLInputElement).type));
            } else if (requestedRole === 'tab') {
              matchesRole =
                tag === 'button' &&
                (el.hasAttribute('aria-selected') ||
                  el.hasAttribute('aria-pressed') ||
                  Boolean(el.closest('nav, header, [role="tablist"]')));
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
          (el.tagName === 'BUTTON' &&
            ((el as HTMLButtonElement).type === 'submit' ||
              (el.getAttribute('type') === null && Boolean(el.closest('form'))))) ||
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
        (tagName === 'button' &&
          ((best.el as HTMLButtonElement).type === 'submit' ||
            (best.el.getAttribute('type') === null && Boolean(best.el.closest('form'))))) ||
        (tagName === 'input' && inputType === 'submit');

      return {
        found: true,
        tagName,
        ...(inputType ? { inputType } : {}),
        isSubmit,
        matchedLabel: best.label.slice(0, 60),
        available,
      };
    },
    { mode, needle: target, markerToken: token, requestedRole: role, attr: TARGET_ATTR },
  );
}

export async function clearTargetMarker(page: Page, token: string): Promise<void> {
  await page
    .evaluate(
      ({ attr, markerToken }) => {
        const el = document.querySelector(`[${attr}="${markerToken}"]`);
        el?.removeAttribute(attr);
      },
      { attr: TARGET_ATTR, markerToken: token },
    )
    .catch(() => {});
}

export function normalizeInputValue(rawValue: string, inputType?: string): string {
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

export async function selectMatchingOption(
  page: Page,
  token: string,
  value: string,
): Promise<{ ok: boolean; available: string[] }> {
  const match = await page.evaluate(
    ({ attr, markerToken, desired }) => {
      const el = document.querySelector(`[${attr}="${markerToken}"]`);
      if (!(el instanceof HTMLSelectElement)) return { ok: false, available: [] as string[] };
      const needle = desired.toLowerCase().replace(/\s+/g, ' ').trim();
      const options = Array.from(el.options).filter(opt => !opt.disabled);
      const available = options
        .map(opt => (opt.textContent || opt.value).trim())
        .filter(Boolean)
        .slice(0, 10);
      const exact =
        options.find(opt => opt.value.toLowerCase().replace(/\s+/g, ' ').trim() === needle) ??
        options.find(opt => (opt.textContent || '').toLowerCase().replace(/\s+/g, ' ').trim() === needle) ??
        options.find(
          opt =>
            (opt.textContent || '').toLowerCase().replace(/\s+/g, ' ').trim().includes(needle) ||
            opt.value.toLowerCase().replace(/\s+/g, ' ').trim().includes(needle),
        );
      if (!exact) return { ok: false, available };
      return { ok: true, optionValue: exact.value, available };
    },
    { attr: TARGET_ATTR, markerToken: token, desired: value },
  );

  if (!match.ok || match.optionValue === undefined) {
    return { ok: false, available: match.available };
  }
  await page.locator(`[${TARGET_ATTR}="${token}"]`).selectOption(match.optionValue, { timeout: 3000 });
  return { ok: true, available: match.available };
}

export function formatAvailableHint(kind: string, available: string[]): string {
  if (!available.length) return `No visible ${kind} were rendered inside #app.`;
  return `Visible ${kind}: ${available.map(item => `"${item}"`).join(', ')}.`;
}

export function summarizePlaywrightInteractionError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const lines = raw
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  const first = lines[0] ?? 'Interaction failed';
  const cause = lines.find(line =>
    /intercepts pointer events|element is not enabled|element is not visible|element is outside of the viewport|element is not stable|did not receive pointer events/i.test(
      line,
    ),
  );
  if (cause && cause !== first) {
    return `${first} (${cause.replace(/^-\s*/, '')})`.slice(0, 420);
  }
  return first.slice(0, 260);
}

export async function describeObscuringElement(page: Page, token: string): Promise<string | undefined> {
  return page
    .evaluate(
      ({ attr, markerToken }) => {
        const target = document.querySelector<HTMLElement>(`[${attr}="${markerToken}"]`);
        if (!target) return undefined;
        const rect = target.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) return 'target element has zero size';
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) {
          return `target center (${Math.round(cx)}, ${Math.round(cy)}) is outside viewport ${window.innerWidth}x${window.innerHeight}`;
        }
        const hit = document.elementFromPoint(cx, cy);
        if (!hit || hit === target || target.contains(hit)) return undefined;
        const tag = hit.tagName.toLowerCase();
        const id = hit.id ? `#${hit.id}` : '';
        const cls =
          typeof hit.className === 'string' && hit.className.trim()
            ? `.${hit.className.trim().split(/\s+/).slice(0, 2).join('.')}`
            : '';
        const text = (hit.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
        return `center point blocked by <${tag}${id}${cls}>${text ? ` ("${text}")` : ''}`;
      },
      { attr: TARGET_ATTR, markerToken: token },
    )
    .catch(() => undefined);
}
