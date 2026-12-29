import type { PersonalAppManifest } from './personal-apps.js';
import { isRecord, type ProtocolBundle, type ProtocolPathDescriptor } from './record-schema.js';

export type RuntimeModuleBundle = ProtocolBundle & { paths: Array<ProtocolPathDescriptor & { parentModule?: string }> };
/** Byte budget for a signed build request, including custom module schemas and generated source. */
export const MAX_APP_BUILD_BYTES = 4 * 1024 * 1024;

type AppVerificationStatus = 'verified' | 'failed' | 'unavailable' | 'skipped';

export interface AppPreviewScreenshot {
  id: string;
  label: string;
  viewport: 'desktop' | 'mobile';
  width: number;
  height: number;
  mimeType: 'image/jpeg';
  dataBase64: string;
}

export const MAX_APP_PREVIEW_SCREENSHOTS = 12;
export const MAX_APP_PREVIEW_IMAGE_BYTES = 512 * 1024;
export const MAX_APP_PREVIEW_TOTAL_BASE64_CHARS = 3_600_000;

export interface AppVerificationSummary {
  status: AppVerificationStatus;
  structuralPassed: boolean;
  requiredViews: Array<{ id: string; completed: boolean }>;
  timedOut: boolean;
  infrastructureError?: { code: string; message: string };
}

const VERIFICATION_STATUSES = new Set<AppVerificationStatus>(['verified', 'failed', 'unavailable', 'skipped']);

function sanitizeShortText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

/** Sanitize and bound a verification summary crossing builder/network/job boundaries. */
export function sanitizeAppVerificationSummary(raw: unknown): AppVerificationSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const status =
    typeof raw.status === 'string' && VERIFICATION_STATUSES.has(raw.status as AppVerificationStatus)
      ? (raw.status as AppVerificationStatus)
      : undefined;
  if (!status) return undefined;

  const requiredViews = Array.isArray(raw.requiredViews)
    ? raw.requiredViews
        .filter(
          (item): item is { id: string; completed: boolean } =>
            isRecord(item) &&
            typeof item.id === 'string' &&
            item.id.trim().length > 0 &&
            typeof item.completed === 'boolean',
        )
        .map(item => ({ id: item.id.trim().slice(0, 48), completed: item.completed }))
        .slice(0, 8)
    : [];

  const infra =
    isRecord(raw.infrastructureError) && typeof raw.infrastructureError.code === 'string'
      ? {
          code: sanitizeShortText(raw.infrastructureError.code, 64) || 'APP_VERIFIER_UNAVAILABLE',
          message: sanitizeShortText(raw.infrastructureError.message, 240) || 'App verification could not complete.',
        }
      : undefined;

  return {
    status,
    structuralPassed: raw.structuralPassed === true,
    requiredViews,
    timedOut: raw.timedOut === true,
    ...(infra ? { infrastructureError: infra } : {}),
  };
}

/** Sanitize and bound captured desktop/mobile preview screenshots crossing worker/RPC boundaries. */
export function sanitizeAppPreviewScreenshots(raw: unknown): AppPreviewScreenshot[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AppPreviewScreenshot[] = [];
  const seenIds = new Set<string>();
  let totalBase64 = 0;
  for (const item of raw) {
    if (out.length >= MAX_APP_PREVIEW_SCREENSHOTS) break;
    if (!isRecord(item)) continue;
    const id = sanitizeShortText(item.id, 48);
    const label = sanitizeShortText(item.label, 64);
    const viewport = item.viewport === 'desktop' || item.viewport === 'mobile' ? item.viewport : undefined;
    const width = typeof item.width === 'number' && Number.isFinite(item.width) ? Math.round(item.width) : 0;
    const height = typeof item.height === 'number' && Number.isFinite(item.height) ? Math.round(item.height) : 0;
    const mimeType = item.mimeType === 'image/jpeg' ? 'image/jpeg' : undefined;
    const dataBase64 = typeof item.dataBase64 === 'string' ? item.dataBase64.trim() : '';
    if (
      !id ||
      !label ||
      !viewport ||
      !mimeType ||
      width <= 0 ||
      height <= 0 ||
      width > 4096 ||
      height > 4096 ||
      !dataBase64
    )
      continue;
    if (
      seenIds.has(id) ||
      !dataBase64.startsWith('/9j/') ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(dataBase64)
    )
      continue;
    const estimatedBytes = Math.floor((dataBase64.length * 3) / 4);
    if (estimatedBytes > MAX_APP_PREVIEW_IMAGE_BYTES) continue;
    if (totalBase64 + dataBase64.length > MAX_APP_PREVIEW_TOTAL_BASE64_CHARS) break;
    seenIds.add(id);
    totalBase64 += dataBase64.length;
    out.push({ id, label, viewport, width, height, mimeType, dataBase64 });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Affirmative verification check shared by artifact caches, remote builder validation,
 * automatic build follow-ups, and manual/connector publication gates.
 * Returns true ONLY when mandatory views completed and nothing timed out or failed.
 */
export function hasCompleteAppVerification(
  verification: AppVerificationSummary | undefined,
  options?: { requireWalletUi?: boolean },
): boolean {
  if (!verification) return false;
  if (verification.status !== 'verified') return false;
  if (!verification.structuralPassed) return false;
  if (verification.timedOut) return false;
  if (verification.infrastructureError) return false;

  const completedViews = new Set(verification.requiredViews.filter(v => v.completed).map(v => v.id));
  const mandatoryViews = options?.requireWalletUi
    ? ['desktop-overview', 'mobile-overview', 'connect-screen']
    : ['desktop-overview', 'mobile-overview'];
  if (!mandatoryViews.every(viewId => completedViews.has(viewId))) {
    return false;
  }
  return !verification.requiredViews.some(v => !v.completed);
}

export interface AppBuildPackage {
  manifest: PersonalAppManifest;
  modules: RuntimeModuleBundle[];
  source: { tsx: string; css: string };
  /** Compiler checks for planned ModuleStore mutation calls before publishing, outside the exported app. */
  requiredWrites?: Array<{ module: string; path: string; operation: 'create' | 'update' | 'delete' }>;
  /** Compiler check that the app uses useEnboxConnection() to own its splash/connect experience. */
  requireWalletUi?: boolean;
  /** Pinned UTC calendar date (YYYY-MM-DD) for deterministic sample fixture generation across UTC midnight and remote builders. */
  fixtureDate?: string;
}

export interface AppArtifact {
  appId: string;
  versionId: string;
  digest: string;
  files: Array<{ path: string; sha256: string; size: number; data: string }>;
  /** Explicit verification summary kept outside `files` and `digest`. */
  verification?: AppVerificationSummary;
  /** Desktop + mobile dummy-data preview screenshots kept outside `files` and `digest`. */
  previews?: AppPreviewScreenshot[];
}
