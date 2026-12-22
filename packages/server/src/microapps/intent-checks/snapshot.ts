import type { Page } from 'playwright-core';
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

export interface DemoWriteLogEntry {
  operation: 'create' | 'update' | 'delete';
  module: string;
  path: string;
  recordId?: string;
  data: Record<string, unknown>;
}

export interface WorkspaceSnapshot {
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
}

export async function collectWorkspaceSnapshot(
  page: Page,
  options: { checkMobileOverflow?: boolean; allowWelcome?: boolean } = {},
): Promise<WorkspaceSnapshot> {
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

export async function installFormInvalidTracker(page: Page): Promise<void> {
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

export async function clearCapturedInvalidEvents(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      (window as unknown as { __briandInvalidEvents?: string[] }).__briandInvalidEvents = [];
    })
    .catch(() => {});
}

export function isPlaywrightTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'TimeoutError' || /timeout \d+ms exceeded/i.test(error.message);
}
