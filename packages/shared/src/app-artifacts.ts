import type { PersonalAppManifest } from './personal-apps.js';
import { isRecord, type ProtocolBundle, type ProtocolPathDescriptor } from './record-schema.js';

export type RuntimeModuleBundle = ProtocolBundle & { paths: Array<ProtocolPathDescriptor & { parentModule?: string }> };
/** Byte budget for a signed build request, including custom module schemas and generated source. */
export const MAX_APP_BUILD_BYTES = 4 * 1024 * 1024;

export type AppVerificationStatus = 'verified' | 'failed' | 'unavailable' | 'skipped';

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
  /** Captured demo-mode screenshots kept outside `files` and `digest` so versions stay deterministic. */
  previews?: AppPreviewScreenshot[];
  /** Explicit verification summary kept outside `files` and `digest`. */
  verification?: AppVerificationSummary;
}
