import { moduleTitle, type DirectoryModule } from '@briand/shared/module-directory';
import { JobWaitError } from '../background-job-runner.js';
import { ACCESS_RANK, mergeAccessLevel, type AccessLevel, type ReviewWait } from './types.js';

export function normalizeModuleAccess(value: unknown): AccessLevel {
  return value === 'delete' ? 'delete' : value === 'read' ? 'read' : 'write';
}

export function mergeModuleAccessMap(map: Map<string, AccessLevel>, uri: string, level: AccessLevel): void {
  const prev = map.get(uri);
  if (!prev || ACCESS_RANK[level] > ACCESS_RANK[prev]) map.set(uri, level);
}

/**
 * Builds a single consolidated `waiting_permission` error from a map of required module
 * access levels, preserving mixed per-module access (`moduleAccess`) and optional connector name.
 */
export function buildPermissionWaitError(
  perModule: ReadonlyMap<string, AccessLevel>,
  directory: readonly DirectoryModule[],
  connectorName?: string,
): JobWaitError {
  const modules = [...perModule.keys()];
  const labels = modules.map(uri => {
    const match = directory.find(item => item.bundle.definition.module === uri);
    return match ? moduleTitle(match.bundle) : uri;
  });
  const accessValues = [...perModule.values()];
  const access: AccessLevel = accessValues.includes('delete')
    ? 'delete'
    : accessValues.includes('write')
      ? 'write'
      : 'read';
  const distinctAccess = new Set(accessValues);
  const moduleAccess = distinctAccess.size > 1 ? Object.fromEntries(perModule.entries()) : undefined;
  const verb = access === 'delete' ? 'remove' : access === 'read' ? 'read' : 'save';
  const message = moduleAccess
    ? `Allow access to ${labels.join(' and ')} to complete the requested changes.`
    : `Allow ${labels.join(' and ')} access to ${verb} the requested records.`;
  return new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', message, {
    permissionRequest: {
      modules,
      access,
      ...(moduleAccess ? { moduleAccess } : {}),
      ...(connectorName ? { connectorName } : {}),
    },
  });
}

/** Builds a single consolidated `waiting_review` error merging review IDs and required access levels. */
export function buildReviewWaitError(reviewWaits: readonly ReviewWait[]): JobWaitError {
  const [first] = reviewWaits;
  const mergedRequiredAccess: Record<string, AccessLevel> = {};
  for (const wait of reviewWaits) {
    for (const [mod, level] of Object.entries(wait.requiredAccess ?? {})) {
      mergeAccessLevel(mergedRequiredAccess, mod, level);
    }
  }
  return new JobWaitError(
    'waiting_review',
    first.code,
    reviewWaits.length === 1 ? first.message : `${reviewWaits.length} records are waiting for your review.`,
    {
      reviewId: first.reviewId,
      reviewIds: reviewWaits.map(wait => wait.reviewId),
      ...(first.issues ? { issues: first.issues } : {}),
      ...(Object.keys(mergedRequiredAccess).length ? { requiredAccess: mergedRequiredAccess } : {}),
    },
  );
}
