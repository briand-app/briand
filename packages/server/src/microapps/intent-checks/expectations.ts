import type { Page } from 'playwright-core';
import type { AppRuntimeCheckExpectation, AppRuntimeCheckFailureKind } from '@briand/shared/app-artifacts';
import { collectWorkspaceSnapshot } from './snapshot.js';
import { clearTargetMarker, formatAvailableHint, markMatchingTarget } from './targets.js';

export interface CheckFailure {
  kind: AppRuntimeCheckFailureKind;
  detail: string;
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

export async function evaluateExpectation(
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
      ) {
        return undefined;
      }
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
    for (let attempt = 0; attempt < 6; attempt++) {
      const snap = await collectWorkspaceSnapshot(page);
      if (!snap.text.toLowerCase().includes(needle)) return undefined;
      if (attempt < 5) await page.waitForTimeout(200);
    }
    return {
      kind: 'assertion_failed',
      detail: `Expected text "${exp.text}" to disappear or stay absent, but it is still visible in #app.`,
    };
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
