import { createHash } from 'node:crypto';
import type { Page } from 'playwright-core';
import type { AppPreviewScreenshot } from '@briand/shared/app-artifacts';
import { collectWorkspaceSnapshot, type WorkspaceSnapshot } from '../intent-checks/index.js';
import { MAX_PREVIEW_BYTES_EACH, MAX_PREVIEW_BYTES_TOTAL, type AppRuntimeIssue } from './report.js';

const SAFE_VIEW_BUTTON_PATTERN =
  /\b(view|map|list|calendar|board|chart|timeline|stats|grid|summary|route|day|schedule|analytics)\b/i;
const MUTATING_BUTTON_PATTERN =
  /\b(delete|remove|reset|clear|disconnect|logout|sign\s*out|cancel|close|submit|save|create|add|edit|connect)\b/i;

interface CandidateButton {
  label: string;
  x: number;
  y: number;
}

export async function findSafeViewCandidates(page: Page, seenLabels: Set<string>): Promise<CandidateButton[]> {
  const candidates = await page.evaluate(() => {
    const selectors = '[role="tab"], nav button, header button, [aria-pressed], button';
    const els = Array.from(document.querySelectorAll<HTMLElement>(selectors));
    const results: Array<{ label: string; x: number; y: number; priority: number }> = [];
    const seen = new Set<HTMLElement>();

    for (const el of els) {
      if (seen.has(el)) continue;
      seen.add(el);
      if ((el as HTMLButtonElement).disabled) continue;
      if (el.getAttribute('aria-disabled') === 'true') continue;
      if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true') continue;
      if (el.closest('[hidden]') || el.closest('.leaflet-control-container') || el.closest('#runtime-dock')) continue;

      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;

      const rect = el.getBoundingClientRect();
      if (rect.width < 12 || rect.height < 12) continue;
      if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= window.innerHeight || rect.left >= window.innerWidth) {
        continue;
      }

      const label = (el.getAttribute('aria-label') || el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!label || label.length > 48) continue;

      const isTabLike =
        el.getAttribute('role') === 'tab' || el.hasAttribute('aria-pressed') || Boolean(el.closest('nav, header'));

      results.push({
        label,
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        priority: isTabLike ? 0 : 1,
      });
    }
    return results;
  });

  const filtered: CandidateButton[] = [];
  candidates.sort((a, b) => a.priority - b.priority);
  for (const item of candidates) {
    if (MUTATING_BUTTON_PATTERN.test(item.label)) continue;
    if (item.priority === 1 && !SAFE_VIEW_BUTTON_PATTERN.test(item.label)) continue;
    const norm = item.label.toLowerCase();
    if (seenLabels.has(norm) || filtered.some(existing => existing.label.toLowerCase() === norm)) continue;
    filtered.push({ label: item.label, x: item.x, y: item.y });
    if (filtered.length >= 4) break;
  }
  return filtered;
}

export function slugId(label: string, fallback: string): string {
  const cleaned = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || fallback;
}

export function createScreenshotCollector(options: {
  shots: AppPreviewScreenshot[];
  maxScreenshots: number;
  isTimedOut: () => boolean;
}) {
  const seenHashes = new Set<string>();
  let totalBytes = 0;

  return async function takeShot(
    page: Page,
    id: string,
    caption: string,
    viewport: 'desktop' | 'mobile',
    dims: { width: number; height: number },
    shotOptions?: { allowDuplicate?: boolean },
  ): Promise<boolean> {
    if (options.isTimedOut() || options.shots.length >= options.maxScreenshots) return false;
    try {
      let buf = await page.screenshot({ type: 'jpeg', quality: 78 });
      for (const quality of [60, 40, 25]) {
        if (buf.byteLength <= MAX_PREVIEW_BYTES_EACH) break;
        if (options.isTimedOut()) return false;
        buf = await page.screenshot({ type: 'jpeg', quality });
      }
      if (buf.byteLength === 0 || buf.byteLength > MAX_PREVIEW_BYTES_EACH) return false;
      if (totalBytes + buf.byteLength > MAX_PREVIEW_BYTES_TOTAL) return false;

      const digest = createHash('sha256').update(buf).digest('hex');
      if (!shotOptions?.allowDuplicate && seenHashes.has(digest)) return false;

      seenHashes.add(digest);
      totalBytes += buf.byteLength;
      options.shots.push({
        id,
        caption,
        width: dims.width,
        height: dims.height,
        viewport,
        mimeType: 'image/jpeg',
        data: buf.toString('base64'),
      });
      return true;
    } catch {
      return false;
    }
  };
}

export async function inspectMapMarkers(
  page: Page,
  viewLabel: string,
  snap: WorkspaceSnapshot | undefined,
  options: {
    demoRecordCount: number;
    renderedWorkspaceTexts: string[];
    isTimedOut: () => boolean;
    addIssue: (issue: AppRuntimeIssue) => void;
  },
): Promise<void> {
  if (!snap) return;
  if (snap.text) options.renderedWorkspaceTexts.push(snap.text);
  if (snap.nonCollapsedMaps > 0 && snap.markerCount === 0 && options.demoRecordCount > 0 && !options.isTimedOut()) {
    await page.waitForTimeout(650);
    const retrySnap = await collectWorkspaceSnapshot(page).catch(() => undefined);
    if (retrySnap?.text) options.renderedWorkspaceTexts.push(retrySnap.text);
    if (retrySnap && retrySnap.nonCollapsedMaps > 0 && retrySnap.markerCount === 0) {
      options.addIssue({
        severity: 'error',
        code: 'EMPTY_MAP',
        message: `Leaflet map on ${viewLabel} rendered 0 markers or overlay features despite ${options.demoRecordCount} demo record(s). Plot saved coordinates (or offline-safe geocoded pins) onto the Leaflet map using L.divIcon or L.circleMarker and verify [lat, lng] coordinate order.`,
      });
    }
  }
}
