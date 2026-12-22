import type { Page } from 'playwright-core';
import {
  type AppRuntimeCheck,
  type AppRuntimeCheckExpectation,
  type AppRuntimeCheckFailureKind,
  type AppRuntimeCheckResult,
  type AppRuntimeCheckStep,
  type AppRuntimeClickRole,
  type AppRuntimeElementRole,
  isWriteLikeCheck,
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

interface DemoWriteLogEntry {
  operation: 'create' | 'update' | 'delete';
  module: string;
  path: string;
  recordId?: string;
  data: Record<string, unknown>;
}

export async function collectWorkspaceSnapshot(
  page: Page,
  options: { checkMobileOverflow?: boolean; allowWelcome?: boolean } = {},
): Promise<{
  text: string;
  fingerprint: string;
  visibleAlerts: string[];
  invalidFormControls: string[];
  capturedInvalidEvents: string[];
  demoWriteCount: number;
  demoWriteLog: DemoWriteLogEntry[];
  visibleMaps: number;
  nonCollapsedMaps: number;
  collapsedMaps: Array<{ width: number; height: number }>;
  markerCount: number;
  blank: boolean;
  runtimeError?: string;
  mobileOverflowPx: number;
  scrollWidth: number;
  innerWidth: number;
  hasVisibleButton: boolean;
}> {
  return page.evaluate(
    ({ checkOverflow, allowWelcome }) => {
      const dot = document.getElementById('runtime-dot');
      const welcomeStatus = document.getElementById('runtime-welcome-status');
      const isRuntimeError = dot?.dataset.state === 'error' || welcomeStatus?.dataset.tone === 'error';
      const runtimeError = isRuntimeError
        ? (
            document.getElementById('runtime-status')?.textContent ||
            document.getElementById('runtime-dock-status')?.textContent ||
            document.querySelector('#app [role="alert"]')?.textContent ||
            'The app could not render.'
          )
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 400)
        : undefined;

      const app = document.getElementById('app');
      const welcome = document.getElementById('runtime-welcome');
      const visibleRoot = app && !app.hidden ? app : allowWelcome && welcome && !welcome.hidden ? welcome : null;

      const textParts: string[] = [];
      const stateParts: string[] = [];
      const visibleAlerts: string[] = [];
      const invalidFormControls: string[] = [];
      let blank = true;
      let hasVisibleButton = false;

      if (visibleRoot) {
        const rootRect = visibleRoot.getBoundingClientRect();
        const baseText = (visibleRoot.innerText || visibleRoot.textContent || '').replace(/\s+/g, ' ').trim();
        const mediaCount = visibleRoot.querySelectorAll('svg, canvas, img, .leaflet-container').length;
        blank = rootRect.height < 24 || (baseText.length === 0 && mediaCount === 0);
        if (baseText) textParts.push(baseText);

        for (const btn of Array.from(visibleRoot.querySelectorAll<HTMLElement>('button, [role="button"]'))) {
          if (btn.closest('#runtime-dock') || btn.closest('[hidden]')) continue;
          const style = getComputedStyle(btn);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
          const bRect = btn.getBoundingClientRect();
          if (bRect.width >= 16 && bRect.height >= 16) {
            hasVisibleButton = true;
            break;
          }
        }

        for (const el of Array.from(
          visibleRoot.querySelectorAll<HTMLElement>('[aria-label], [title], input, textarea, select'),
        )) {
          if (el.closest('#runtime-dock') || el.closest('[hidden]')) continue;
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;

          const aria = el.getAttribute('aria-label');
          if (aria) textParts.push(aria);
          const title = el.getAttribute('title');
          if (title) textParts.push(title);
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
            if (el.validity && !el.validity.valid) {
              const label = aria || el.name || el.getAttribute('placeholder') || el.tagName.toLowerCase();
              const msg = el.validationMessage || 'invalid value';
              if (invalidFormControls.length < 6) {
                invalidFormControls.push(`${label}: ${msg.slice(0, 120)}`);
              }
            }
          }
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            if (el.value) stateParts.push(`val:${el.value.slice(0, 48)}`);
            if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
              stateParts.push(`${el.name || el.id || 'chk'}:${el.checked ? '1' : '0'}`);
            }
          } else if (el instanceof HTMLSelectElement) {
            stateParts.push(`sel:${el.value}`);
          }
        }

        for (const ctrl of Array.from(
          visibleRoot.querySelectorAll<HTMLElement>(
            '[aria-selected], [aria-pressed], [aria-checked], [aria-expanded], dialog[open], [role="dialog"], form',
          ),
        )) {
          if (ctrl.closest('#runtime-dock') || ctrl.closest('[hidden]')) continue;
          const style = getComputedStyle(ctrl);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
          const rect = ctrl.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;

          const tag = ctrl.tagName.toLowerCase();
          const role = ctrl.getAttribute('role') || tag;
          const label = (ctrl.getAttribute('aria-label') || ctrl.textContent || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 32);
          const flags = [
            ctrl.getAttribute('aria-selected'),
            ctrl.getAttribute('aria-pressed'),
            ctrl.getAttribute('aria-checked'),
            ctrl.getAttribute('aria-expanded'),
          ]
            .filter(Boolean)
            .join(',');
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
      const collapsedMaps: Array<{ width: number; height: number }> = [];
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
        } else {
          collapsedMaps.push({ width: Math.round(rect.width), height: Math.round(rect.height) });
        }
      }

      const demoWritesRaw = Number(document.documentElement.dataset.briandDemoWrites || '0');
      const demoWriteCount = Number.isFinite(demoWritesRaw) ? demoWritesRaw : 0;
      let demoWriteLog: DemoWriteLogEntry[] = [];
      try {
        const parsed = JSON.parse(document.documentElement.dataset.briandDemoWriteLog || '[]');
        if (Array.isArray(parsed)) {
          demoWriteLog = parsed.filter((item): item is DemoWriteLogEntry =>
            Boolean(
              item &&
                typeof item === 'object' &&
                (item.operation === 'create' || item.operation === 'update' || item.operation === 'delete') &&
                typeof item.module === 'string' &&
                typeof item.path === 'string' &&
                item.data &&
                typeof item.data === 'object',
            ),
          );
        }
      } catch {
        demoWriteLog = [];
      }
      const rawInvalid = (window as unknown as { __briandInvalidEvents?: unknown }).__briandInvalidEvents;
      const capturedInvalidEvents = Array.isArray(rawInvalid)
        ? rawInvalid.filter((entry): entry is string => typeof entry === 'string').slice(0, 6)
        : [];
      const scrollWidth = Math.round(document.documentElement.scrollWidth);
      const innerWidth = Math.round(window.innerWidth);
      const mobileOverflowPx = checkOverflow ? Math.max(0, scrollWidth - innerWidth) : 0;
      const text = textParts.join(' ').replace(/\s+/g, ' ').trim();
      const fingerprint = `${text} || states:${stateParts.join('|')} || maps:${nonCollapsedMaps}:${markerCount}`;
      return {
        text,
        fingerprint,
        visibleAlerts,
        invalidFormControls,
        capturedInvalidEvents,
        demoWriteCount,
        demoWriteLog,
        visibleMaps,
        nonCollapsedMaps,
        collapsedMaps,
        markerCount,
        blank,
        ...(runtimeError ? { runtimeError } : {}),
        mobileOverflowPx,
        scrollWidth,
        innerWidth,
        hasVisibleButton,
      };
    },
    { checkOverflow: Boolean(options.checkMobileOverflow), allowWelcome: Boolean(options.allowWelcome) },
  );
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

async function clearTargetMarker(page: Page, token: string): Promise<void> {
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

async function selectMatchingOption(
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

function formatAvailableHint(kind: string, available: string[]): string {
  if (!available.length) return `No visible ${kind} were rendered inside #app.`;
  return `Visible ${kind}: ${available.map(item => `"${item}"`).join(', ')}.`;
}

interface CheckFailure {
  kind: AppRuntimeCheckFailureKind;
  detail: string;
}

interface PayloadLeaf {
  key: string;
  value: string | number | boolean;
}

function collectLeafEntries(value: unknown, out: PayloadLeaf[], key = '', depth = 0): void {
  if (depth > 5 || out.length >= 120) return;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    out.push({ key, value });
  } else if (Array.isArray(value)) {
    for (const item of value) collectLeafEntries(item, out, key, depth + 1);
  } else if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) collectLeafEntries(v, out, k, depth + 1);
  }
}

function splitIdentifierTokens(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(token => token.length >= 2);
}

function leafKeyMatchesTarget(key: string, target: string): boolean {
  if (!key || !target) return false;
  const keyTokens = splitIdentifierTokens(key);
  const targetTokens = splitIdentifierTokens(target);
  if (keyTokens.length === 0 || targetTokens.length === 0) return false;
  const keyJoined = keyTokens.join('');
  const targetJoined = targetTokens.join('');
  if (keyJoined === targetJoined) return true;
  return keyTokens.every(token => targetTokens.includes(token));
}

const DATE_ONLY_PATTERN = /^(\d{4}-\d{2}-\d{2})$/;
const ISO_DATETIME_WITH_TZ_PATTERN =
  /^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;
const LOCAL_DATETIME_PATTERN = /^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2})(?::(\d{2})(?:\.\d+)?)?$/;

function parseTimestampMatch(leafTrim: string, needleTrim: string): boolean | undefined {
  // 1. Date-only intent (e.g. <input type="date"> "2026-12-20"): may match a date-only string
  //    or an ISO timestamp on that exact calendar date.
  const dateOnly = DATE_ONLY_PATTERN.exec(needleTrim)?.[1];
  if (dateOnly) {
    return leafTrim === dateOnly || leafTrim.startsWith(`${dateOnly}T`) || leafTrim.startsWith(`${dateOnly} `);
  }

  // 2. Explicit timezone offset intent (e.g. "2026-12-20T09:00:00Z" or "2026-12-20T04:00:00-05:00"):
  //    compare exact UTC instants; NEVER fall back to date-only matching.
  if (ISO_DATETIME_WITH_TZ_PATTERN.test(needleTrim)) {
    const needleMs = Date.parse(needleTrim.replace(' ', 'T'));
    if (!Number.isFinite(needleMs)) return false;
    if (!ISO_DATETIME_WITH_TZ_PATTERN.test(leafTrim)) return false;
    const leafMs = Date.parse(leafTrim.replace(' ', 'T'));
    return Number.isFinite(leafMs) && Math.abs(leafMs - needleMs) < 1_000;
  }

  // 3. Local clock-time intent (e.g. <input type="datetime-local"> "2026-12-20T09:00"):
  //    match identical local date+HH:MM (or exact instant in the browser/host local timezone).
  const localNeedle = LOCAL_DATETIME_PATTERN.exec(needleTrim);
  if (localNeedle) {
    const localLeaf = LOCAL_DATETIME_PATTERN.exec(leafTrim);
    if (localLeaf) {
      const sameDateAndHm = localLeaf[1] === localNeedle[1] && localLeaf[2] === localNeedle[2];
      const needleSec = localNeedle[3] ?? '00';
      const leafSec = localLeaf[3] ?? '00';
      return sameDateAndHm && needleSec === leafSec;
    }
    if (ISO_DATETIME_WITH_TZ_PATTERN.test(leafTrim)) {
      const expectedLocalMs = Date.parse(needleTrim.replace(' ', 'T'));
      const leafMs = Date.parse(leafTrim.replace(' ', 'T'));
      return Number.isFinite(expectedLocalMs) && Number.isFinite(leafMs) && Math.abs(leafMs - expectedLocalMs) < 1_000;
    }
    return false;
  }

  return undefined;
}

function leafValueMatchesExact(leaf: string | number | boolean, rawNeedle: string): boolean {
  const trimmed = rawNeedle.replace(/\s+/g, ' ').trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  const numericClean = trimmed.replace(/[$,\s]/g, '');
  const numericNeedle = /^-?\d+(?:\.\d+)?$/.test(numericClean) ? Number(numericClean) : Number.NaN;

  if (typeof leaf === 'string') {
    const leafTrim = leaf.replace(/\s+/g, ' ').trim();
    const leafNorm = leafTrim.toLowerCase();
    // Timestamp values use strict date/instant semantics before generic string equality.
    const tsMatch = parseTimestampMatch(leafTrim, trimmed);
    if (tsMatch !== undefined) return tsMatch;
    // Exact normalized equality (no arbitrary substring/prefix collisions like SEVN matching SEVNX).
    if (leafNorm === lower) return true;
    if (Number.isFinite(numericNeedle)) {
      const leafClean = leafTrim.replace(/[$,\s]/g, '');
      const leafNum = /^-?\d+(?:\.\d+)?$/.test(leafClean) ? Number(leafClean) : Number.NaN;
      if (Number.isFinite(leafNum) && Math.abs(leafNum - numericNeedle) < 1e-6) return true;
    }
  } else if (typeof leaf === 'number' && Number.isFinite(numericNeedle)) {
    if (Math.abs(leaf - numericNeedle) < 1e-6) return true;
  } else if (typeof leaf === 'boolean') {
    if ((leaf && lower === 'true') || (!leaf && lower === 'false')) return true;
  }
  return false;
}

function writePayloadMatchesValue(data: Record<string, unknown>, rawNeedle: string, targetHint?: string): boolean {
  const trimmed = rawNeedle.replace(/\s+/g, ' ').trim();
  if (!trimmed) return true;

  const entries: PayloadLeaf[] = [];
  collectLeafEntries(data, entries);

  const arrayMatchesSplitNeedle = (arr: unknown[]): boolean => {
    const parts = trimmed
      .split(/[,;\n]+/)
      .map(part => part.trim())
      .filter(Boolean);
    if (parts.length < 2) return false;
    return parts.every(part =>
      arr.some(
        item =>
          (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') &&
          leafValueMatchesExact(item, part),
      ),
    );
  };

  const findMatchingArrays = (
    value: unknown,
    key = '',
    depth = 0,
    out: Array<{ key: string; items: unknown[] }> = [],
  ): Array<{ key: string; items: unknown[] }> => {
    if (depth > 5 || out.length >= 40) return out;
    if (Array.isArray(value)) {
      out.push({ key, items: value });
    } else if (isRecord(value)) {
      for (const [k, v] of Object.entries(value)) findMatchingArrays(v, k, depth + 1, out);
    }
    return out;
  };

  // When the payload includes keys matching the filled input's target label (e.g. target "Symbol" -> key "symbol"),
  // require the value in a matching field rather than letting an unrelated field (e.g. notes) satisfy the check.
  if (targetHint) {
    const matchingKeyEntries = entries.filter(entry => leafKeyMatchesTarget(entry.key, targetHint));
    if (matchingKeyEntries.length > 0) {
      if (matchingKeyEntries.some(entry => leafValueMatchesExact(entry.value, trimmed))) return true;
      const matchingArrays = findMatchingArrays(data).filter(arr => leafKeyMatchesTarget(arr.key, targetHint));
      return matchingArrays.some(arr => arrayMatchesSplitNeedle(arr.items));
    }
  }

  if (entries.some(entry => leafValueMatchesExact(entry.value, trimmed))) return true;
  return findMatchingArrays(data).some(arr => arrayMatchesSplitNeedle(arr.items));
}

function demoWriteMatchesCheck(
  entry: DemoWriteLogEntry,
  check: AppRuntimeCheck,
  requiredOp: 'create' | 'update' | 'delete' | 'any_write',
  effectiveFillValues?: ReadonlyMap<number, string>,
): boolean {
  if (requiredOp === 'delete') {
    if (entry.operation !== 'delete') return false;
    if (check.expectedModule && entry.module !== check.expectedModule) return false;
    if (check.expectedPath && entry.path !== check.expectedPath) return false;
    return true;
  }
  // Accept both create and update on the exact expected module/path when submitted values match:
  // demo fixtures pre-seed records (including nested paths like event/response), so legitimate
  // upsert flows (e.g. RSVP reply) call patch even when a planner labeled expectedOperation:"create".
  if (entry.operation !== 'create' && entry.operation !== 'update') return false;
  if (check.expectedModule && entry.module !== check.expectedModule) return false;
  if (check.expectedPath && entry.path !== check.expectedPath) return false;

  const fillSteps = check.steps
    .map((step, index) => ({ step, index }))
    .filter(
      (item): item is { step: Extract<AppRuntimeCheckStep, { action: 'fill' }>; index: number } =>
        item.step.action === 'fill',
    )
    .map(({ step, index }) => ({
      target: step.target,
      rawValue: step.value.replace(/\s+/g, ' ').trim(),
      value: (effectiveFillValues?.get(index) ?? step.value).replace(/\s+/g, ' ').trim(),
    }))
    .filter(step => step.value.length >= 2);
  const expectedTexts = check.expect
    .filter((exp): exp is Extract<AppRuntimeCheckExpectation, { kind: 'text_visible' }> => exp.kind === 'text_visible')
    .map(exp => exp.text.replace(/\s+/g, ' ').trim())
    .filter(text => text.length >= 2);

  // Pair expected visible texts with the matching fill step so both exact normalized value
  // and (when a payload key matches the input target) field placement are verified.
  const primaryChecks: Array<{ value: string; target?: string }> = [];
  for (const text of expectedTexts) {
    const matchedFill = fillSteps.find(
      fill =>
        fill.value.toLowerCase() === text.toLowerCase() ||
        fill.rawValue.toLowerCase() === text.toLowerCase() ||
        fill.value.toLowerCase().includes(text.toLowerCase()) ||
        fill.rawValue.toLowerCase().includes(text.toLowerCase()) ||
        text.toLowerCase().includes(fill.value.toLowerCase()) ||
        text.toLowerCase().includes(fill.rawValue.toLowerCase()),
    );
    if (matchedFill) {
      primaryChecks.push({ value: matchedFill.value, target: matchedFill.target });
    }
  }
  if (primaryChecks.length > 0) {
    return primaryChecks.every(item => writePayloadMatchesValue(entry.data, item.value, item.target));
  }
  if (fillSteps.length > 0) {
    return fillSteps.some(item => writePayloadMatchesValue(entry.data, item.value, item.target));
  }
  return true;
}

async function installFormInvalidTracker(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as unknown as {
      __briandInvalidEvents?: string[];
      __briandInvalidListenerInstalled?: boolean;
    };
    win.__briandInvalidEvents = [];
    if (!win.__briandInvalidListenerInstalled) {
      win.__briandInvalidListenerInstalled = true;
      document.addEventListener(
        'invalid',
        event => {
          const target = event.target;
          if (
            !(
              target instanceof HTMLInputElement ||
              target instanceof HTMLTextAreaElement ||
              target instanceof HTMLSelectElement
            )
          ) {
            return;
          }
          if (target.closest('#runtime-dock')) return;
          const label =
            target.getAttribute('aria-label') ||
            target.name ||
            target.getAttribute('placeholder') ||
            target.tagName.toLowerCase();
          const msg = target.validationMessage || 'invalid value';
          const list = win.__briandInvalidEvents ?? (win.__briandInvalidEvents = []);
          if (list.length < 6) list.push(`${label}: ${msg.slice(0, 120)}`);
        },
        true,
      );
    }
  });
}

async function clearCapturedInvalidEvents(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      (window as unknown as { __briandInvalidEvents?: string[] }).__briandInvalidEvents = [];
    })
    .catch(() => {});
}

interface StepOutcome {
  failure?: CheckFailure;
  filledValue?: string;
}

const MONTH_SHORT = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'] as const;
const MONTH_LONG = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
] as const;

function textMatchesFormattedIsoDate(renderedLower: string, rawNeedle: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/.exec(rawNeedle.trim());
  if (!m) return false;
  const year = m[1]!;
  const monthNum = Number(m[2]!);
  const dayNum = Number(m[3]!);
  if (monthNum < 1 || monthNum > 12 || dayNum < 1 || dayNum > 31) return false;
  const monShort = MONTH_SHORT[monthNum - 1]!;
  const monLong = MONTH_LONG[monthNum - 1]!;
  const dd = m[3]!;
  const mm = m[2]!;
  const candidates = [
    `${year}-${mm}-${dd}`,
    `${monShort} ${dayNum}`,
    `${monShort} ${dd}`,
    `${monLong} ${dayNum}`,
    `${dayNum} ${monShort}`,
    `${dd} ${monShort}`,
    `${monthNum}/${dayNum}/${year}`,
    `${mm}/${dd}/${year}`,
    `${monthNum}/${dayNum}`,
  ];
  return candidates.some(token => renderedLower.includes(token));
}

function summarizePlaywrightInteractionError(error: unknown): string {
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

async function describeObscuringElement(page: Page, token: string): Promise<string | undefined> {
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

async function runSingleStep(page: Page, step: AppRuntimeCheckStep, stepIndex: number): Promise<StepOutcome> {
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
    return {
      failure: {
        kind: 'target_not_found',
        detail: `Step ${stepIndex + 1} (${step.action} "${step.target}") could not find a matching visible element. ${formatAvailableHint(kind, resolved.available)}`,
      },
    };
  }

  const locator = page.locator(`[${TARGET_ATTR}="${token}"]`);
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
    if (step.action === 'click') {
      const looksLikeSubmit = Boolean(resolved.isSubmit || SUBMIT_LABEL_PATTERN.test(step.target));
      if (looksLikeSubmit) await clearCapturedInvalidEvents(page);
      await locator.click({ timeout: 3000 });
      await page.waitForTimeout(looksLikeSubmit ? 550 : 350);
    } else if (step.action === 'fill') {
      if (resolved.tagName === 'select') {
        const selected = await selectMatchingOption(page, token, step.value);
        if (!selected.ok) {
          return {
            failure: {
              kind: 'validation_error',
              detail: `Step ${stepIndex + 1} (fill/select "${step.target}" = "${step.value}") found dropdown "${resolved.matchedLabel}" but no option matched "${step.value}". ${formatAvailableHint('options', selected.available)}`,
            },
          };
        }
        await page.waitForTimeout(180);
        return { filledValue: step.value };
      } else {
        const val = normalizeInputValue(step.value, resolved.inputType);
        await locator.fill(val, { timeout: 3000 });
        await page.waitForTimeout(140);
        return { filledValue: val };
      }
    } else if (step.action === 'select') {
      if (resolved.tagName === 'select') {
        const selected = await selectMatchingOption(page, token, step.value);
        if (!selected.ok) {
          return {
            failure: {
              kind: 'validation_error',
              detail: `Step ${stepIndex + 1} (select "${step.target}" = "${step.value}") found dropdown "${resolved.matchedLabel}" but no option matched "${step.value}". ${formatAvailableHint('options', selected.available)}`,
            },
          };
        }
      } else {
        await locator.click({ timeout: 3000 });
      }
      await page.waitForTimeout(200);
    } else if (step.action === 'toggle') {
      await locator.click({ timeout: 3000 });
      await page.waitForTimeout(250);
    }
    return {};
  } catch (error) {
    const summary = summarizePlaywrightInteractionError(error);
    const obscured = await describeObscuringElement(page, token);
    const detailMsg = obscured && !summary.includes('intercepts pointer events') ? `${summary}; ${obscured}` : summary;
    return {
      failure: {
        kind: 'assertion_failed',
        detail: `Step ${stepIndex + 1} (${step.action} "${step.target}") failed to interact with "${resolved.matchedLabel ?? step.target}": ${detailMsg.slice(0, 460)}`,
      },
    };
  } finally {
    await clearTargetMarker(page, token);
  }
}

async function evaluateExpectation(
  page: Page,
  exp: AppRuntimeCheckExpectation,
  context: {
    beforeFingerprint: string;
    writeLike: boolean;
    writeConfirmed: boolean;
    sawIntermediateDomChange: boolean;
  },
): Promise<CheckFailure | undefined> {
  if (exp.kind === 'text_visible') {
    const needle = exp.text.toLowerCase();
    for (let attempt = 0; attempt < 6; attempt++) {
      const snap = await collectWorkspaceSnapshot(page);
      const renderedLower = snap.text.toLowerCase();
      if (
        renderedLower.includes(needle) ||
        (context.writeConfirmed && textMatchesFormattedIsoDate(renderedLower, exp.text))
      )
        return undefined;
      if (snap.visibleAlerts.length > 0 && attempt >= 2) {
        return {
          kind: 'validation_error',
          detail: `Expected text "${exp.text}" to appear, but it was not rendered (visible alert: "${snap.visibleAlerts[0]}").`,
        };
      }
      const blockedControl = snap.capturedInvalidEvents[0];
      if (context.writeLike && !context.writeConfirmed && blockedControl && attempt >= 2) {
        return {
          kind: 'validation_error',
          detail: `Expected text "${exp.text}" to appear after submitting, but form validation blocked it (${blockedControl}).`,
        };
      }
      await page.waitForTimeout(200);
    }
    const finalSnap = await collectWorkspaceSnapshot(page);
    if (finalSnap.visibleAlerts.length > 0) {
      return {
        kind: 'validation_error',
        detail: `Expected text "${exp.text}" to be visible in #app after completing the flow, but it was not found. Visible alert: "${finalSnap.visibleAlerts[0]}".`,
      };
    }
    const finalBlocked = finalSnap.capturedInvalidEvents[0];
    if (context.writeLike && !context.writeConfirmed && finalBlocked) {
      return {
        kind: 'validation_error',
        detail: `Expected text "${exp.text}" to be visible in #app after submitting, but form validation blocked it (${finalBlocked}).`,
      };
    }
    return {
      kind: 'assertion_failed',
      detail: `Expected text "${exp.text}" to be visible in #app after completing the flow, but it was not found.`,
    };
  }

  if (exp.kind === 'text_absent') {
    const needle = exp.text.toLowerCase();
    const snap = await collectWorkspaceSnapshot(page);
    if (snap.text.toLowerCase().includes(needle)) {
      return {
        kind: 'assertion_failed',
        detail: `Expected text "${exp.text}" to disappear or stay absent, but it is still visible in #app.`,
      };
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
        const snap = await collectWorkspaceSnapshot(page);
        if (snap.visibleAlerts.length > 0) {
          return {
            kind: 'validation_error',
            detail: `Expected element "${exp.target}"${exp.role ? ` (role: ${exp.role})` : ''} to be visible, but a visible alert appeared: "${snap.visibleAlerts[0]}".`,
          };
        }
        return {
          kind: 'assertion_failed',
          detail: `Expected element "${exp.target}"${exp.role ? ` (role: ${exp.role})` : ''} to be visible, but it was not found. ${formatAvailableHint('elements', resolved.available)}`,
        };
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
      return {
        kind: 'assertion_failed',
        detail: `Expected a visible Leaflet map (.leaflet-container) with at least ${minCount} marker(s), but no visible map was rendered.`,
      };
    }
    if (last.nonCollapsedMaps === 0) {
      return {
        kind: 'assertion_failed',
        detail: `Expected a non-collapsed Leaflet map with at least ${minCount} marker(s), but the visible map container has collapsed dimensions (<80x80px).`,
      };
    }
    return {
      kind: 'assertion_failed',
      detail: `Expected at least ${minCount} map marker(s)/overlay feature(s) on the Leaflet map, but found ${last.markerCount}. Ensure saved coordinates (or offline-safe geocoding) plot L.divIcon or L.circleMarker pins onto the map.`,
    };
  }

  if (exp.kind === 'dom_changed') {
    const snap = await collectWorkspaceSnapshot(page);
    if (context.sawIntermediateDomChange) return undefined;
    if (snap.fingerprint === context.beforeFingerprint) {
      return {
        kind: 'assertion_failed',
        detail:
          'Expected the interaction to visibly update the UI (view, filter, state, or rendered records), but the rendered DOM did not change.',
      };
    }
    return undefined;
  }

  if (exp.kind === 'no_alert_error') {
    const snap = await collectWorkspaceSnapshot(page);
    if (snap.visibleAlerts.length > 0) {
      return {
        kind: 'validation_error',
        detail: `Unexpected visible error alert rendered: "${snap.visibleAlerts[0]}".`,
      };
    }
    // Only fail on HTML5 constraint validation actually triggered during form submission,
    // NEVER on freshly reset empty required fields after a valid save!
    if (snap.capturedInvalidEvents.length > 0) {
      return {
        kind: 'validation_error',
        detail: `Form validation failed on submit (${snap.capturedInvalidEvents[0]}).`,
      };
    }
    if (snap.runtimeError) {
      return {
        kind: 'runtime_error',
        detail: `Runtime error occurred during check: "${snap.runtimeError}".`,
      };
    }
    return undefined;
  }

  return undefined;
}

export function isPlaywrightTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'TimeoutError' || /timeout \d+ms exceeded/i.test(error.message);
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
      await installFormInvalidTracker(page);
    } catch (error) {
      if (options.isTimedOut()) break;
      // Propagate infrastructure navigation timeouts to the outer verifier so they classify as
      // APP_VERIFICATION_TIMEOUT (`unavailable`) instead of consuming a source repair attempt.
      if (isPlaywrightTimeoutError(error)) throw error;
      results.push({
        id: check.id,
        description: check.description,
        passed: false,
        failureKind: 'navigation_error',
        detail: `Could not load demo mode for check: ${error instanceof Error ? error.message.slice(0, 180) : 'navigation failed'}`,
      });
      continue;
    }

    if (options.isTimedOut()) break;

    const beforeErrors = options.getUncaughtErrorCount();
    const beforeSnap = await collectWorkspaceSnapshot(page).catch(() => undefined);
    const beforeFingerprint = beforeSnap?.fingerprint ?? '';
    const beforeDemoWriteCount = beforeSnap?.demoWriteCount ?? 0;
    const beforeDemoWriteLogLen = beforeSnap?.demoWriteLog.length ?? 0;
    const requiredWriteOp: 'create' | 'update' | 'delete' | 'any_write' | undefined =
      check.expectedOperation === 'create'
        ? 'create'
        : check.expectedOperation === 'update'
          ? 'update'
          : check.expectedOperation === 'delete'
            ? 'delete'
            : check.expectedOperation === 'read'
              ? undefined
              : isWriteLikeCheck(check.steps)
                ? 'any_write'
                : undefined;
    const writeLike = requiredWriteOp !== undefined;

    let failure: CheckFailure | undefined;
    const effectiveFillValues = new Map<number, string>();
    const trackIntermediateDom = check.steps.length > 1 && check.expect.some(exp => exp.kind === 'dom_changed');
    let sawIntermediateDomChange = false;
    for (let i = 0; i < check.steps.length; i++) {
      if (options.isTimedOut()) break;
      const stepOutcome = await runSingleStep(page, check.steps[i]!, i);
      if (stepOutcome.filledValue !== undefined) {
        effectiveFillValues.set(i, stepOutcome.filledValue);
      }
      if (stepOutcome.failure) {
        failure = stepOutcome.failure;
        break;
      }
      if (options.getUncaughtErrorCount() > beforeErrors) {
        failure = {
          kind: 'runtime_error',
          detail: `Step ${i + 1} (${check.steps[i]!.action} "${check.steps[i]!.target}") triggered an uncaught exception: ${options.getLatestUncaughtError() ?? 'runtime error'}`,
        };
        break;
      }
      if (trackIntermediateDom && !sawIntermediateDomChange && i < check.steps.length - 1) {
        const midSnap = await collectWorkspaceSnapshot(page).catch(() => undefined);
        if (midSnap && midSnap.fingerprint !== beforeFingerprint) {
          sawIntermediateDomChange = true;
        }
      }
    }

    // Check-level demo-store mutation assertion: runs ONCE independently of DOM expectations
    // so optimistic UI updates without ModuleStore mutations or unrelated writes NEVER pass.
    let writeConfirmed = false;
    if (!failure && !options.isTimedOut() && requiredWriteOp) {
      let latestSnap = await collectWorkspaceSnapshot(page);
      for (let attempt = 0; attempt < 6; attempt++) {
        if (options.isTimedOut()) break;
        const delta = Math.max(0, latestSnap.demoWriteCount - beforeDemoWriteCount);
        const newEntries =
          delta === 0
            ? []
            : latestSnap.demoWriteLog.length >= beforeDemoWriteLogLen + delta
              ? latestSnap.demoWriteLog.slice(beforeDemoWriteLogLen)
              : latestSnap.demoWriteLog.slice(-delta);
        if (newEntries.some(entry => demoWriteMatchesCheck(entry, check, requiredWriteOp, effectiveFillValues))) {
          writeConfirmed = true;
          break;
        }
        if (attempt >= 2 && (latestSnap.visibleAlerts.length > 0 || latestSnap.capturedInvalidEvents.length > 0)) {
          break;
        }
        await page.waitForTimeout(200);
        latestSnap = await collectWorkspaceSnapshot(page);
      }

      if (!writeConfirmed && !options.isTimedOut()) {
        const delta = Math.max(0, latestSnap.demoWriteCount - beforeDemoWriteCount);
        const newEntries =
          delta === 0
            ? []
            : latestSnap.demoWriteLog.length >= beforeDemoWriteLogLen + delta
              ? latestSnap.demoWriteLog.slice(beforeDemoWriteLogLen)
              : latestSnap.demoWriteLog.slice(-delta);
        if (latestSnap.visibleAlerts.length > 0) {
          failure = {
            kind: 'validation_error',
            detail: `Form submission did not persist a matching demo record (visible alert: "${latestSnap.visibleAlerts[0]}").`,
          };
        } else if (latestSnap.capturedInvalidEvents.length > 0) {
          failure = {
            kind: 'validation_error',
            detail: `Form submission was blocked by input validation (${latestSnap.capturedInvalidEvents[0]}) and did not save a demo record.`,
          };
        } else if (newEntries.length > 0) {
          const observed = newEntries.map(e => `${e.operation}(${e.path || e.module})`).join(', ');
          failure = {
            kind: 'assertion_failed',
            detail: `Expected a matching demo ${requiredWriteOp === 'any_write' ? 'write' : requiredWriteOp} carrying the submitted values, but only unrelated write(s) occurred: ${observed}.`,
          };
        } else {
          failure = {
            kind: 'assertion_failed',
            detail: `Expected a demo-mode ${requiredWriteOp === 'any_write' ? 'create/update' : requiredWriteOp} write to persist via ModuleStore (col.create.run / col.patch.run / col.delete.run on useFeature(AppStore)), but no demo record was written.`,
          };
        }
      }
    }

    if (!failure && !options.isTimedOut()) {
      const orderedExpectations = [
        ...check.expect.filter(exp => exp.kind !== 'no_alert_error'),
        ...check.expect.filter(exp => exp.kind === 'no_alert_error'),
      ];
      for (const exp of orderedExpectations) {
        if (options.isTimedOut()) break;
        const expError = await evaluateExpectation(page, exp, {
          beforeFingerprint,
          writeLike,
          writeConfirmed,
          sawIntermediateDomChange,
        });
        if (expError) {
          failure = expError;
          break;
        }
      }
    }

    if (!failure && options.getUncaughtErrorCount() > beforeErrors) {
      failure = {
        kind: 'runtime_error',
        detail: `Check triggered an uncaught exception: ${options.getLatestUncaughtError() ?? 'runtime error'}`,
      };
    }

    if (options.isTimedOut()) break;

    results.push({
      id: check.id,
      description: check.description,
      passed: !failure,
      ...(failure ? { failureKind: failure.kind, detail: failure.detail } : {}),
    });
  }

  return results;
}
