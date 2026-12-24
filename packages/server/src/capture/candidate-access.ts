import type { BackgroundDataRecord, BackgroundDataResult } from '@briand/shared/background-data';
import { moduleParentSetup, moduleTitle, type DirectoryModule } from '@briand/shared/module-directory';
import { appPathParent } from '@briand/shared/personal-apps';
import { canonicalJson, validRecordParent } from '@briand/shared/record-schema';
import type { CaptureCandidate, CapturePolicy, CaptureReview } from '@briand/shared/workspace-protocol';
import { JobExecutionError, JobWaitError } from '../background-job-runner.js';
import { completeDateTimes } from '../record-repair.js';
import { ancestorChain, resolveParentChain } from './links.js';
import { evaluateCandidateReviewPolicy, requiredFileAccess } from './policy-helpers.js';
import { stageReviewProposal } from './reviews-receipts.js';
import {
  asData,
  extractPermissionRequest,
  hash,
  mergeAccessLevel,
  toValidationIssues,
  type AccessLevel,
  type CandidateExecutionContext,
} from './types.js';
import { findWritableDescriptor, type CapturePathDescriptor } from './validation.js';

export type { CapturePathDescriptor };

export interface SaveContext {
  exec: CandidateExecutionContext;
  item: DirectoryModule;
  path: CapturePathDescriptor;
  original: CaptureCandidate;
  policy: CapturePolicy | undefined;
  reviewId: string;
  review: CaptureReview | undefined;
  reviewRecord: BackgroundDataRecord | undefined;
}

const waitDirectlyForPermission = (
  exec: CandidateExecutionContext,
  review: CaptureReview | undefined,
  connectorName: string | undefined,
) => Boolean(connectorName) || exec.isMcpChannel || review?.status === 'approved';

function recordDisabledCandidate(exec: CandidateExecutionContext, original: CaptureCandidate): void {
  exec.checkpoint.results.push({
    candidateId: original.id,
    module: original.module,
    path: original.path,
    status: 'disabled',
  });
  exec.context.checkpoint('capturing', exec.checkpoint);
}

function checkConnectorAccess(
  exec: CandidateExecutionContext,
  module: string,
): { connectorName?: string; missing: boolean } {
  try {
    return { connectorName: exec.host.options.checkRequester?.(exec.context, module), missing: false };
  } catch (error) {
    const request = extractPermissionRequest(error);
    if (!request) throw error;
    return {
      connectorName: typeof request.connectorName === 'string' ? request.connectorName : undefined,
      missing: true,
    };
  }
}

/** Normalizes, validates, and stages a candidate review proposal (with optional required wallet access). */
async function stageCandidateForAccessOrReview(
  exec: CandidateExecutionContext,
  item: DirectoryModule,
  path: CapturePathDescriptor,
  candidate: CaptureCandidate,
  reviewId: string,
  reviewRecord: BackgroundDataRecord | undefined,
  opts: {
    requiredAccess?: Record<string, AccessLevel>;
    reason: string | ((norm: { normalizedData: Record<string, unknown>; valid: boolean }) => string);
    operationId: string;
    waitCode: string;
  },
): Promise<void> {
  const normalizedData = completeDateTimes(candidate.data, path.schema, exec.input.timeZone);
  const validation = await exec.validate(path.schema, item.bundle.schemas, normalizedData);
  const issues = !validation.valid ? toValidationIssues(validation.errors) : [];
  const validationIssues = issues.length ? issues : undefined;
  const reason =
    typeof opts.reason === 'function' ? opts.reason({ normalizedData, valid: validation.valid }) : opts.reason;
  await stageReviewProposal(exec, {
    reviewId,
    reviewRecord,
    candidate: { ...candidate, data: normalizedData },
    reason,
    requiredAccess: opts.requiredAccess,
    validationIssues,
    operationId: opts.operationId,
    waitCode: opts.waitCode,
    waitIssues: validationIssues,
    waitRequiredAccess: opts.requiredAccess,
  });
}

async function handleMissingModuleAccess(
  ctx: SaveContext,
  candidate: CaptureCandidate,
  missingModules: Record<string, AccessLevel>,
  connectorName: string | undefined,
  opts?: { abstainIfPassive?: boolean; includeFileAccess?: BackgroundDataResult['modules'] },
): Promise<void> {
  const { exec, item, path, original, reviewId, review, reviewRecord } = ctx;
  if (waitDirectlyForPermission(exec, review, connectorName)) {
    for (const [mod, level] of Object.entries(missingModules)) exec.addPermissionWait(mod, level, connectorName);
    return;
  }
  if (opts?.abstainIfPassive) {
    recordDisabledCandidate(exec, original);
    return;
  }
  const requiredAccess: Record<string, AccessLevel> = { ...missingModules };
  if (opts?.includeFileAccess !== undefined) {
    for (const [mod, level] of Object.entries(requiredFileAccess(candidate.fileLinks, opts.includeFileAccess))) {
      mergeAccessLevel(requiredAccess, mod, level);
    }
  }
  const missingLabels = Object.keys(missingModules).map(
    uri => exec.directory.find(entry => entry.bundle.definition.module === uri)?.bundle.label ?? uri,
  );
  await stageCandidateForAccessOrReview(exec, item, path, candidate, reviewId, reviewRecord, {
    requiredAccess,
    reason: `Review these fields and enable wallet access to ${missingLabels.join(' and ')} before saving.`,
    operationId: `review-access:${candidate.id}:${exec.context.lease.generation}`,
    waitCode: 'CAPTURE_MODULE_ACCESS_REQUIRED',
  });
}

async function stagePendingChildReview(
  exec: CandidateExecutionContext,
  original: CaptureCandidate,
  linkParentId: string,
): Promise<void> {
  const childItem = exec.directory.find(entry => entry.bundle.definition.module === original.module);
  const childPolicy = childItem ? (await exec.policies()).find(policy => policy.module === original.module) : undefined;
  if (!childItem || childPolicy?.mode === 'disabled') return;

  const accessLevel: AccessLevel = original.operation === 'delete' ? 'delete' : 'write';
  const req = checkConnectorAccess(exec, original.module);
  if (req.missing) {
    exec.addPermissionWait(original.module, accessLevel, req.connectorName);
    return;
  }
  const childAccessMissing = !(await exec.worker()).modules?.includes(original.module);
  const childReviewId = `capture-${original.id}`;
  const childReviewRecord = await exec.getReviewRecord(childReviewId);
  const childReview = childReviewRecord?.data as unknown as CaptureReview | undefined;
  if (childReview?.status === 'dismissed') {
    recordDisabledCandidate(exec, original);
    return;
  }
  if (childAccessMissing && waitDirectlyForPermission(exec, childReview, req.connectorName)) {
    exec.addPermissionWait(original.module, accessLevel, req.connectorName);
    return;
  }
  if (
    exec.permissionModules.size ||
    !exec.reviewWaits.some(w => w.reviewId === `capture-${linkParentId}`) ||
    childReview?.status === 'approved'
  ) {
    return;
  }
  const childPath = findWritableDescriptor(childItem.bundle, original.path);
  if (!childPath) return;

  await stageCandidateForAccessOrReview(
    exec,
    childItem,
    childPath,
    { ...original, parentCandidateId: linkParentId },
    childReviewId,
    childReviewRecord,
    {
      requiredAccess: childAccessMissing ? { [original.module]: 'write' } : undefined,
      reason: ({ normalizedData, valid }) => {
        const { reasons } = evaluateCandidateReviewPolicy({
          exec,
          item: childItem,
          candidate: original,
          policy: childPolicy,
          data: normalizedData,
          valid,
          accessMissing: childAccessMissing,
        });
        return reasons.length ? reasons.join(' ') : 'Waiting for its parent record to be confirmed before saving.';
      },
      operationId: `review:${original.id}`,
      waitCode: childAccessMissing ? 'CAPTURE_MODULE_ACCESS_REQUIRED' : 'CAPTURE_REVIEW_REQUIRED',
    },
  );
}

/** Resolves a batch parent link before preparing a child candidate; returns `true` when already handled. */
export async function resolvePendingParentLink(
  exec: CandidateExecutionContext,
  original: CaptureCandidate,
): Promise<boolean> {
  const linkParentId = original.parentCandidateId;
  if (!linkParentId || original.parentContextId) return false;

  const root = exec.checkpoint.results.find(result => result.candidateId === linkParentId);
  if (root?.status === 'disabled') {
    const childReviewId = `capture-${original.id}`;
    const rec = await exec.getReviewRecord(childReviewId);
    const rev = rec?.data as unknown as CaptureReview | undefined;
    if (rev && rev.status !== 'dismissed' && rev.status !== 'committed') {
      await exec.host.upsert(
        exec.owner,
        'review',
        childReviewId,
        asData({ ...rev, status: 'dismissed', updatedAt: exec.context.lease.job.createdAt }),
        `review-parent-dismissed:${original.id}`,
        exec.context,
        rec ?? null,
      );
    }
    recordDisabledCandidate(exec, original);
    return true;
  }
  if (!root?.recordId && (exec.reviewWaits.length || exec.permissionModules.size)) {
    await stagePendingChildReview(exec, original, linkParentId);
    return true;
  }
  if (!root?.recordId) {
    throw new JobExecutionError(
      'UNCONFIRMED_DWN_WRITE',
      'The parent record must be saved before adding nested records.',
    );
  }
  original.parentContextId = root.contextId ?? root.recordId;
  return false;
}

async function resolveNestedAccessAndParent(
  ctx: SaveContext,
  candidate: CaptureCandidate,
  resolvedParent: { module: string; path: string },
  access: BackgroundDataResult,
  connectorName: string | undefined,
): Promise<boolean> {
  const { exec, item, original, reviewId, reviewRecord } = ctx;
  const isInteractive = exec.options.directRequest === true || Boolean(connectorName) || exec.isMcpChannel;
  const chain = await resolveParentChain(
    exec.host,
    exec.owner,
    item.bundle,
    candidate.path,
    exec.directory,
    access.modules,
    exec.context,
  );
  const childAccessMissing = !access.modules?.includes(candidate.module);
  if (chain.missingModules.length > 0 || childAccessMissing) {
    const missingModules: Record<string, AccessLevel> = {};
    for (const mod of chain.missingModules) missingModules[mod] = mod === candidate.module ? 'write' : 'read';
    if (childAccessMissing) missingModules[candidate.module] = 'write';
    await handleMissingModuleAccess(ctx, candidate, missingModules, connectorName ?? chain.connectorName, {
      abstainIfPassive: !isInteractive && chain.missingModules.length > 0,
    });
    return true;
  }

  const pendingBatchParent = exec.checkpoint.candidates.some(
    other =>
      other.id !== original.id &&
      other.module === resolvedParent.module &&
      other.path === resolvedParent.path &&
      !exec.checkpoint.results.some(res => res.candidateId === other.id),
  );
  if (pendingBatchParent && (exec.reviewWaits.length || exec.permissionModules.size)) return true;

  const validParents = (chain.rows ?? []).filter(entry => validRecordParent(candidate.path, entry.record.contextId));
  const createdInBatch = new Set(
    exec.checkpoint.results
      .filter(
        r =>
          r.status === 'saved' && r.contextId && r.module === resolvedParent.module && r.path === resolvedParent.path,
      )
      .map(r => r.contextId!),
  );
  if (!chain.truncated && validParents.length === 1 && !createdInBatch.has(validParents[0].record.contextId!)) {
    candidate.parentContextId = validParents[0].record.contextId;
    return false;
  }
  if (!isInteractive) {
    recordDisabledCandidate(exec, original);
    return true;
  }
  if (validParents.length >= 1) {
    const parentBundle = exec.directory.find(entry => entry.bundle.definition.module === resolvedParent.module)?.bundle;
    const parentLabel = parentBundle ? moduleTitle(parentBundle) : resolvedParent.module;
    const childLeaf = candidate.path.split('/').at(-1) ?? 'record';
    const parentChoices = validParents.slice(0, 50).map(entry => ({
      contextId: entry.record.contextId!,
      label: `${entry.trail.join(' › ').slice(0, 100)} · ${entry.record.updatedAt}`,
      module: resolvedParent.module,
      path: resolvedParent.path,
    }));
    await stageReviewProposal(exec, {
      reviewId,
      reviewRecord,
      candidate,
      reason:
        validParents.length === 1
          ? `Confirm which ${parentLabel} record this ${childLeaf} belongs to before saving.`
          : `Multiple parent records exist in ${parentLabel}. Choose which one this ${childLeaf} belongs to before saving.`,
      parentChoices,
      operationId: `review-parent:${candidate.id}:${hash(canonicalJson(parentChoices)).slice(0, 16)}`,
      waitCode: 'CAPTURE_PARENT_REQUIRED',
    });
    return true;
  }
  const req = moduleParentSetup(
    item.bundle,
    exec.directory.map(e => e.bundle),
  ).requirements.find(e => e.childPath === candidate.path);
  throw new JobExecutionError(
    'PARENT_RECORD_REQUIRED',
    req?.explanation ??
      `Create or choose a parent record (${resolvedParent.path}) before saving to ${item.bundle.label}.`,
    false,
  );
}

export async function checkAccessAndPlacement(
  ctx: SaveContext,
  candidate: CaptureCandidate,
): Promise<{ waited: true } | { waited: false; access: BackgroundDataResult; connectorName?: string }> {
  const { exec, item } = ctx;
  const req = checkConnectorAccess(exec, candidate.module);
  const access = await exec.worker();
  const resolvedParent =
    !candidate.parentContextId && !candidate.parentCandidateId ? appPathParent(item.bundle, candidate.path) : undefined;
  if (req.missing) {
    if (resolvedParent) {
      for (const mod of [...new Set(ancestorChain(item.bundle, candidate.path, exec.directory).map(s => s.module))]) {
        let modMissing = false;
        try {
          exec.host.options.checkRequester?.(exec.context, mod, mod === candidate.module ? 'write' : 'read');
        } catch (err) {
          if (err instanceof JobWaitError && err.status === 'waiting_permission') modMissing = true;
          else throw err;
        }
        if (modMissing || !access.modules?.includes(mod)) {
          exec.addPermissionWait(mod, mod === candidate.module ? 'write' : 'read', req.connectorName);
        }
      }
    }
    exec.addPermissionWait(candidate.module, 'write', req.connectorName);
    return { waited: true };
  }
  if (resolvedParent) {
    return (await resolveNestedAccessAndParent(ctx, candidate, resolvedParent, access, req.connectorName))
      ? { waited: true }
      : { waited: false, access, connectorName: req.connectorName };
  }
  if (!access.modules?.includes(candidate.module)) {
    await handleMissingModuleAccess(ctx, candidate, { [candidate.module]: 'write' }, req.connectorName, {
      includeFileAccess: access.modules ?? [],
    });
    return { waited: true };
  }
  return { waited: false, access, connectorName: req.connectorName };
}
