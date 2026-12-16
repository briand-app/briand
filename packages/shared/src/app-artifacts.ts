import type { PersonalAppManifest } from './personal-apps.js';
import { isRecord, type ProtocolBundle, type ProtocolPathDescriptor } from './record-schema.js';

export type RuntimeModuleBundle = ProtocolBundle & { paths: Array<ProtocolPathDescriptor & { parentModule?: string }> };
/** Byte budget for a signed build request, including custom module schemas and generated source. */
export const MAX_APP_BUILD_BYTES = 4 * 1024 * 1024;

export const MAX_APP_VERIFICATION_CHECKS = 4;
export const MAX_APP_VERIFICATION_STEPS = 6;
export const MAX_APP_VERIFICATION_EXPECTATIONS = 4;

export type AppRuntimeClickRole = 'button' | 'tab' | 'link' | 'checkbox' | 'radio' | 'menuitem' | 'any';
export type AppRuntimeElementRole = 'button' | 'tab' | 'dialog' | 'form' | 'heading' | 'any';

export type AppRuntimeCheckStep =
  | { action: 'click'; target: string; role?: AppRuntimeClickRole }
  | { action: 'fill'; target: string; value: string }
  | { action: 'select'; target: string; value: string }
  | { action: 'toggle'; target: string };

export type AppRuntimeCheckExpectation =
  | { kind: 'text_visible'; text: string }
  | { kind: 'text_absent'; text: string }
  | { kind: 'element_visible'; target: string; role?: AppRuntimeElementRole }
  | { kind: 'map_markers'; minCount?: number }
  | { kind: 'dom_changed' }
  | { kind: 'no_alert_error' };

export interface AppRuntimeCheck {
  /** Short machine-friendly identifier, e.g. "map-view-pins" or "add-expense". */
  id: string;
  /** Plain-English intent description of what this check validates. */
  description: string;
  /** Interactive demo-mode steps run in sequence (0 to 6 steps). */
  steps: AppRuntimeCheckStep[];
  /** Assertions verified after steps complete (1 to 4 assertions). */
  expect: AppRuntimeCheckExpectation[];
}

export interface AppRuntimeCheckResult {
  id: string;
  description: string;
  passed: boolean;
  detail?: string;
}

const CLICK_ROLES = new Set<AppRuntimeClickRole>(['button', 'tab', 'link', 'checkbox', 'radio', 'menuitem', 'any']);
const ELEMENT_ROLES = new Set<AppRuntimeElementRole>(['button', 'tab', 'dialog', 'form', 'heading', 'any']);

function sanitizeCheckSlug(raw: unknown, fallback: string): string {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const slug = text.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return slug || fallback;
}

function sanitizeShortText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

/** Validate and clamp planner-authored declarative runtime checks before build/Playwright execution. */
export function sanitizeAppVerificationChecks(raw: unknown): AppRuntimeCheck[] {
  if (!Array.isArray(raw)) return [];
  const checks: AppRuntimeCheck[] = [];
  const usedIds = new Set<string>();
  const priorFilledValues = new Set<string>();

  for (const item of raw) {
    if (checks.length >= MAX_APP_VERIFICATION_CHECKS) break;
    if (!isRecord(item)) continue;
    const description = sanitizeShortText(item.description, 200);
    if (!description) continue;

    let id = sanitizeCheckSlug(item.id, `check-${checks.length + 1}`);
    if (usedIds.has(id)) {
      let n = 2;
      while (usedIds.has(`${id}-${n}`)) n++;
      id = `${id}-${n}`.slice(0, 48);
    }

    const steps: AppRuntimeCheckStep[] = [];
    const currentFilledValues = new Set<string>();
    let dependsOnEarlierCheck = false;
    if (Array.isArray(item.steps)) {
      for (const rawStep of item.steps) {
        if (steps.length >= MAX_APP_VERIFICATION_STEPS) break;
        if (!isRecord(rawStep) || typeof rawStep.action !== 'string') continue;
        const action = rawStep.action.trim().toLowerCase();
        const target = sanitizeShortText(rawStep.target, 80);
        if (!target) continue;
        if (action === 'click') {
          const normTarget = target.toLowerCase();
          if (priorFilledValues.has(normTarget) && !currentFilledValues.has(normTarget)) {
            dependsOnEarlierCheck = true;
            break;
          }
          const role = typeof rawStep.role === 'string' && CLICK_ROLES.has(rawStep.role as AppRuntimeClickRole)
            ? (rawStep.role as AppRuntimeClickRole)
            : undefined;
          steps.push({ action: 'click', target, ...(role && role !== 'any' ? { role } : {}) });
        } else if (action === 'fill') {
          const value = typeof rawStep.value === 'number' || typeof rawStep.value === 'boolean'
            ? String(rawStep.value)
            : sanitizeShortText(rawStep.value, 120);
          if (!value) continue;
          currentFilledValues.add(value.toLowerCase());
          steps.push({ action: 'fill', target, value });
        } else if (action === 'select') {
          const value = typeof rawStep.value === 'number'
            ? String(rawStep.value)
            : sanitizeShortText(rawStep.value, 120);
          if (!value) continue;
          steps.push({ action: 'select', target, value });
        } else if (action === 'toggle') {
          const normTarget = target.toLowerCase();
          if (priorFilledValues.has(normTarget) && !currentFilledValues.has(normTarget)) {
            dependsOnEarlierCheck = true;
            break;
          }
          steps.push({ action: 'toggle', target });
        }
      }
    }
    if (dependsOnEarlierCheck) continue;

    const expect: AppRuntimeCheckExpectation[] = [];
    if (Array.isArray(item.expect)) {
      for (const rawExp of item.expect) {
        if (expect.length >= MAX_APP_VERIFICATION_EXPECTATIONS) break;
        if (!isRecord(rawExp) || typeof rawExp.kind !== 'string') continue;
        const kind = rawExp.kind.trim().toLowerCase();
        if (kind === 'text_visible') {
          const text = sanitizeShortText(rawExp.text, 120);
          if (text) expect.push({ kind: 'text_visible', text });
        } else if (kind === 'text_absent') {
          const text = sanitizeShortText(rawExp.text, 120);
          if (text) expect.push({ kind: 'text_absent', text });
        } else if (kind === 'element_visible') {
          const target = sanitizeShortText(rawExp.target, 80);
          if (!target) continue;
          const role = typeof rawExp.role === 'string' && ELEMENT_ROLES.has(rawExp.role as AppRuntimeElementRole)
            ? (rawExp.role as AppRuntimeElementRole)
            : undefined;
          expect.push({ kind: 'element_visible', target, ...(role && role !== 'any' ? { role } : {}) });
        } else if (kind === 'map_markers') {
          const minCount = typeof rawExp.minCount === 'number' && Number.isInteger(rawExp.minCount)
            ? Math.max(1, Math.min(20, rawExp.minCount))
            : 1;
          expect.push({ kind: 'map_markers', minCount });
        } else if (kind === 'dom_changed') {
          expect.push({ kind: 'dom_changed' });
        } else if (kind === 'no_alert_error') {
          expect.push({ kind: 'no_alert_error' });
        }
      }
    }

    if (!expect.length) continue;
    usedIds.add(id);
    for (const v of currentFilledValues) priorFilledValues.add(v);
    checks.push({ id, description, steps, expect });
  }

  return checks;
}

export interface AppBuildPackage {
  manifest: PersonalAppManifest;
  modules: RuntimeModuleBundle[];
  source: { tsx: string; css: string };
  /** Compiler checks for planned bridge calls before publishing, outside the exported app. */
  requiredWrites?: Array<{ module: string; path: string; operation: 'create' | 'update' }>;
  /** Compiler check that the app uses useWallet() to own its splash/connect experience. */
  requireWalletUi?: boolean;
  /** Declarative app-specific runtime verification checks executed in Playwright demo mode, outside exported files. */
  verificationChecks?: AppRuntimeCheck[];
}
export interface AppPreviewScreenshot {
  id: string;
  caption: string;
  width: number;
  height: number;
  viewport?: 'desktop' | 'mobile';
  mimeType: 'image/jpeg';
  data: string;
}

export interface AppArtifact {
  appId: string;
  versionId: string;
  digest: string;
  files: Array<{ path: string; sha256: string; size: number; data: string }>;
  sourceArchive: string;
  /** Captured demo-mode screenshots kept outside `files` and `digest` so versions stay deterministic. */
  previews?: AppPreviewScreenshot[];
}
