import { ATTACHMENT_PROTOCOL_URI } from '@briand/shared/attachment-protocol';
import type { BackgroundDataRecord, BackgroundDataResult } from '@briand/shared/background-data';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import {
  captureDescriptors,
  hasSensitiveFields,
  moduleFingerprintSource,
  moduleParentSetup,
  moduleTitle,
  type DirectoryModule,
} from '@briand/shared/module-directory';
import { appPathParent } from '@briand/shared/personal-apps';
import { canonicalJson, validRecordParent } from '@briand/shared/record-schema';
import type { CaptureCandidate, CapturePolicy, CaptureReview } from '@briand/shared/workspace-protocol';
import { JobExecutionError, JobWaitError } from '../background-job-runner.js';
import { completeDateTimes } from '../record-repair.js';
import { WATCHLIST_MODULE, WATCHLIST_STOCK_PATH } from '../record-requests.js';
import { ancestorChain, resolveParentChain } from './links.js';
import { isExcerptSupported } from './parsing.js';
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

type RawCapturePathDescriptor = ReturnType<typeof captureDescriptors>[number];
export type CapturePathDescriptor = RawCapturePathDescriptor & {
  schema: NonNullable<RawCapturePathDescriptor['schema']>;
};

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

function recordDisabledCandidate(exec: CandidateExecutionContext, original: CaptureCandidate): void {
  exec.checkpoint.results.push({
    candidateId: original.id,
    module: original.module,
    path: original.path,
    status: 'disabled',
  });
  exec.context.checkpoint('capturing', exec.checkpoint);
}

async function stagePendingChildReview(
  exec: CandidateExecutionContext,
  original: CaptureCandidate,
  linkParentId: string,
): Promise<void> {
  const childItem = exec.directory.find(entry => entry.bundle.definition.module === original.module);
  const childPolicy = childItem ? (await exec.policies()).find(policy => policy.module === original.module) : undefined;
  if (!childItem || childPolicy?.mode === 'disabled') return;

  let childConnector: string | undefined;
  try {
    childConnector = exec.host.options.checkRequester?.(exec.context, original.module);
  } catch (error) {
    const request = extractPermissionRequest(error);
    if (!request) throw error;
    exec.addPermissionWait(
      original.module,
      original.operation === 'delete' ? 'delete' : 'write',
      typeof request.connectorName === 'string' ? request.connectorName : undefined,
    );
    return;
  }

  const access = await exec.worker();
  const childAccessMissing = !access.modules?.includes(original.module);
  const childReviewId = `capture-${original.id}`;
  const childReviewRecord = await exec.getReviewRecord(childReviewId);
  const childReview = childReviewRecord?.data as unknown as CaptureReview | undefined;
  if (childReview?.status === 'dismissed') {
    recordDisabledCandidate(exec, original);
    return;
  }
  if (childAccessMissing && (Boolean(childConnector) || exec.isMcpChannel || childReview?.status === 'approved')) {
    exec.addPermissionWait(original.module, original.operation === 'delete' ? 'delete' : 'write', childConnector);
    return;
  }
  if (exec.permissionModules.size || !exec.reviewWaits.some(wait => wait.reviewId === `capture-${linkParentId}`)) {
    return;
  }
  if (childReview?.status === 'approved') return;

  const childPath = captureDescriptors(childItem.bundle).find(p => p.path === original.path);
  if (!childPath?.supported || childPath.role || !childPath.encrypted || !childPath.schema) return;

  const normalizedChildData = completeDateTimes(original.data, childPath.schema, exec.input.timeZone);
  const childValidation = await exec.validate(childPath.schema, childItem.bundle.schemas, normalizedChildData);
  const childEvidenceSupported = isExcerptSupported(exec.input.text, original.evidence.excerpt);
  const childAutomatic =
    !exec.options.requireReview &&
    ((exec.options.directRequest === true && (!childPolicy || childPolicy.mode === 'requested')) ||
      (childPolicy?.mode === 'automatic' &&
        childPolicy.moduleFingerprint === hash(moduleFingerprintSource(childItem.bundle))));
  const childReasons = [
    ...(childAccessMissing
      ? [`Review these fields and enable wallet access to ${childItem.bundle.label} before saving.`]
      : []),
    ...(!childValidation.valid ? ['Some fields do not match the module schema.'] : []),
    ...(exec.options.requireReview
      ? ['Confirm these initial records for your new collection before saving.']
      : !childAutomatic
        ? ['Automatic saving is not enabled for this module version.']
        : []),
    ...(original.ambiguous || original.confidence < 0.9 || !childEvidenceSupported
      ? ['The source or interpretation needs confirmation.']
      : []),
    ...(hasSensitiveFields(normalizedChildData, childItem.capture) ? ['This change contains sensitive data.'] : []),
  ];
  const childIssues = !childValidation.valid ? toValidationIssues(childValidation.errors) : undefined;
  const childRequiredAccess: Record<string, AccessLevel> | undefined = childAccessMissing
    ? { [original.module]: 'write' }
    : undefined;
  await stageReviewProposal(exec, {
    reviewId: childReviewId,
    reviewRecord: childReviewRecord,
    candidate: { ...original, parentCandidateId: linkParentId, data: normalizedChildData },
    reason: childReasons.length
      ? childReasons.join(' ')
      : 'Waiting for its parent record to be confirmed before saving.',
    requiredAccess: childRequiredAccess,
    validationIssues: childIssues,
    operationId: `review:${original.id}`,
    waitCode: childAccessMissing ? 'CAPTURE_MODULE_ACCESS_REQUIRED' : 'CAPTURE_REVIEW_REQUIRED',
    waitIssues: childIssues,
    waitRequiredAccess: childRequiredAccess,
  });
}

/**
 * Resolves a batch parent link before preparing a child candidate.
 * Returns `true` when the child was already handled (disabled or staged alongside a waiting parent).
 */
export async function resolvePendingParentLink(
  exec: CandidateExecutionContext,
  original: CaptureCandidate,
): Promise<boolean> {
  const linkParentId =
    original.parentCandidateId ??
    (exec.checkpoint.watchlistRootCandidateId &&
    original.id !== exec.checkpoint.watchlistRootCandidateId &&
    original.module === WATCHLIST_MODULE &&
    original.path === WATCHLIST_STOCK_PATH
      ? exec.checkpoint.watchlistRootCandidateId
      : undefined);
  if (!linkParentId || original.parentContextId) return false;

  const root = exec.checkpoint.results.find(result => result.candidateId === linkParentId);
  if (root?.status === 'disabled') {
    const childReviewId = `capture-${original.id}`;
    const existingChildReviewRecord = await exec.getReviewRecord(childReviewId);
    const existingChildReview = existingChildReviewRecord?.data as unknown as CaptureReview | undefined;
    if (
      existingChildReview &&
      existingChildReview.status !== 'dismissed' &&
      existingChildReview.status !== 'committed'
    ) {
      await exec.host.upsert(
        exec.owner,
        'review',
        childReviewId,
        asData({ ...existingChildReview, status: 'dismissed', updatedAt: exec.context.lease.job.createdAt }),
        `review-parent-dismissed:${original.id}`,
        exec.context,
        existingChildReviewRecord ?? null,
      );
    }
    recordDisabledCandidate(exec, original);
    return true;
  }

  // When the parent is waiting for permission or review, check child permissions too;
  // if permissions are satisfied and the parent is waiting for review, stage the child
  // review alongside the parent so the owner confirms parent + children in one pass.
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

async function handleMissingNestedAccess(
  ctx: SaveContext,
  candidate: CaptureCandidate,
  missingParentModules: string[],
  childAccessMissing: boolean,
  effectiveConnector: string | undefined,
  isInteractiveRequest: boolean,
): Promise<void> {
  const { exec, item, path, original, reviewId, review, reviewRecord } = ctx;
  if (Boolean(effectiveConnector) || exec.isMcpChannel || review?.status === 'approved') {
    for (const missingMod of missingParentModules) {
      exec.addPermissionWait(missingMod, missingMod === candidate.module ? 'write' : 'read', effectiveConnector);
    }
    if (childAccessMissing) exec.addPermissionWait(candidate.module, 'write', effectiveConnector);
    return;
  }
  if (!isInteractiveRequest && missingParentModules.length > 0) {
    // Passive extraction abstains when ancestor access is missing so it never asks for incomplete grants.
    recordDisabledCandidate(exec, original);
    return;
  }
  const requiredAccess: Record<string, AccessLevel> = {};
  for (const missingMod of missingParentModules) {
    requiredAccess[missingMod] = missingMod === candidate.module ? 'write' : 'read';
  }
  if (childAccessMissing) requiredAccess[candidate.module] = 'write';
  const missingLabels = Object.keys(requiredAccess).map(
    uri => exec.directory.find(entry => entry.bundle.definition.module === uri)?.bundle.label ?? uri,
  );
  const normalizedData = completeDateTimes(candidate.data, path.schema, exec.input.timeZone);
  const validation = await exec.validate(path.schema, item.bundle.schemas, normalizedData);
  const schemaIssues = !validation.valid ? toValidationIssues(validation.errors) : [];
  await stageReviewProposal(exec, {
    reviewId,
    reviewRecord,
    candidate: { ...candidate, data: normalizedData },
    reason: `Review these fields and enable wallet access to ${missingLabels.join(' and ')} before saving.`,
    requiredAccess,
    validationIssues: schemaIssues.length ? schemaIssues : undefined,
    operationId: `review-access:${candidate.id}:${exec.context.lease.generation}`,
    waitCode: 'CAPTURE_MODULE_ACCESS_REQUIRED',
    waitIssues: schemaIssues.length ? schemaIssues : undefined,
    waitRequiredAccess: requiredAccess,
  });
}

async function resolveNestedAccessAndParent(
  ctx: SaveContext,
  candidate: CaptureCandidate,
  resolvedParent: { module: string; path: string },
  access: BackgroundDataResult,
  connectorName: string | undefined,
): Promise<boolean> {
  const { exec, item, original, reviewId, reviewRecord } = ctx;
  const isInteractiveRequest = exec.options.directRequest === true || Boolean(connectorName) || exec.isMcpChannel;
  const resolvedChain = await resolveParentChain(
    exec.host,
    exec.owner,
    item.bundle,
    candidate.path,
    exec.directory,
    access.modules,
    exec.context,
  );
  const effectiveConnector = connectorName ?? resolvedChain.connectorName;
  const childAccessMissing = !access.modules?.includes(candidate.module);
  if (resolvedChain.missingModules.length > 0 || childAccessMissing) {
    await handleMissingNestedAccess(
      ctx,
      candidate,
      resolvedChain.missingModules,
      childAccessMissing,
      effectiveConnector,
      isInteractiveRequest,
    );
    return true;
  }

  // Wait if a compatible batch parent candidate in this same job is still pending permission or review,
  // so the owner sees live parent choices only after batch parents are decided (and never rejected ones).
  const pendingBatchParent = exec.checkpoint.candidates.some(
    other =>
      other.id !== original.id &&
      other.module === resolvedParent.module &&
      other.path === resolvedParent.path &&
      !exec.checkpoint.results.some(res => res.candidateId === other.id),
  );
  if (pendingBatchParent && (exec.reviewWaits.length || exec.permissionModules.size)) return true;

  const validParentRows = (resolvedChain.rows ?? []).filter(entry =>
    validRecordParent(candidate.path, entry.record.contextId),
  );
  const createdInBatchContextIds = new Set(
    exec.checkpoint.results
      .filter(
        res =>
          res.status === 'saved' &&
          res.contextId &&
          res.module === resolvedParent.module &&
          res.path === resolvedParent.path,
      )
      .map(res => res.contextId!),
  );
  if (
    !resolvedChain.truncated &&
    validParentRows.length === 1 &&
    !createdInBatchContextIds.has(validParentRows[0].record.contextId!)
  ) {
    candidate.parentContextId = validParentRows[0].record.contextId;
    delete candidate.needsPlacement;
    return false;
  }
  if (!isInteractiveRequest) {
    recordDisabledCandidate(exec, original);
    return true;
  }
  if (validParentRows.length >= 1) {
    const parentBundle = exec.directory.find(entry => entry.bundle.definition.module === resolvedParent.module)?.bundle;
    const parentLabel = parentBundle ? moduleTitle(parentBundle) : resolvedParent.module;
    const parentChoices = validParentRows.slice(0, 50).map(entry => ({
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
        validParentRows.length === 1
          ? `Confirm which ${parentLabel} record this ${candidate.path.split('/').at(-1) ?? 'record'} belongs to before saving.`
          : `Multiple parent records exist in ${parentLabel}. Choose which one this ${candidate.path.split('/').at(-1) ?? 'record'} belongs to before saving.`,
      parentChoices,
      operationId: `review-parent:${candidate.id}:${hash(canonicalJson(parentChoices)).slice(0, 16)}`,
      waitCode: 'CAPTURE_PARENT_REQUIRED',
    });
    return true;
  }
  const setup = moduleParentSetup(
    item.bundle,
    exec.directory.map(entry => entry.bundle),
  );
  const req = setup.requirements.find(entry => entry.childPath === candidate.path);
  throw new JobExecutionError(
    'PARENT_RECORD_REQUIRED',
    req?.explanation ??
      `Create or choose a parent record (${resolvedParent.path}) before saving to ${item.bundle.label}.`,
    false,
  );
}

async function checkTopLevelAccess(
  ctx: SaveContext,
  candidate: CaptureCandidate,
  access: BackgroundDataResult,
  connectorName: string | undefined,
): Promise<boolean> {
  const { exec, item, path, reviewId, review, reviewRecord } = ctx;
  if (access.modules?.includes(candidate.module)) return false;
  if (Boolean(connectorName) || exec.isMcpChannel || review?.status === 'approved') {
    exec.addPermissionWait(candidate.module, 'write', connectorName);
    return true;
  }
  const normalizedData = completeDateTimes(candidate.data, path.schema, exec.input.timeZone);
  const validation = await exec.validate(path.schema, item.bundle.schemas, normalizedData);
  const schemaIssues = !validation.valid ? toValidationIssues(validation.errors) : [];
  const requiredAccess: Record<string, AccessLevel> = { [candidate.module]: 'write' };
  if (candidate.fileLinks?.some(link => link.kind === 'attachment')) {
    if (!access.modules?.includes(ATTACHMENT_PROTOCOL_URI))
      mergeAccessLevel(requiredAccess, ATTACHMENT_PROTOCOL_URI, 'read');
    if (!access.modules?.includes(FILES_PROTOCOL_URI)) mergeAccessLevel(requiredAccess, FILES_PROTOCOL_URI, 'write');
  } else if (candidate.fileLinks?.length && !access.modules?.includes(FILES_PROTOCOL_URI)) {
    mergeAccessLevel(requiredAccess, FILES_PROTOCOL_URI, 'read');
  }
  await stageReviewProposal(exec, {
    reviewId,
    reviewRecord,
    candidate: { ...candidate, data: normalizedData },
    reason: `Review these fields and enable wallet access to ${item.bundle.label} before saving.`,
    requiredAccess,
    validationIssues: schemaIssues.length ? schemaIssues : undefined,
    operationId: `review-access:${candidate.id}:${exec.context.lease.generation}`,
    waitCode: 'CAPTURE_MODULE_ACCESS_REQUIRED',
    waitIssues: schemaIssues.length ? schemaIssues : undefined,
    waitRequiredAccess: requiredAccess,
  });
  return true;
}

export async function checkAccessAndPlacement(
  ctx: SaveContext,
  candidate: CaptureCandidate,
): Promise<{ waited: true } | { waited: false; access: BackgroundDataResult; connectorName?: string }> {
  const { exec, item } = ctx;
  let connectorName: string | undefined;
  let childConnectorMissing = false;
  try {
    connectorName = exec.host.options.checkRequester?.(exec.context, candidate.module);
  } catch (error) {
    // A connected tool needs the owner's approval per collection: gather ancestor + child into one request.
    const request = extractPermissionRequest(error);
    if (!request) throw error;
    childConnectorMissing = true;
    connectorName = typeof request.connectorName === 'string' ? request.connectorName : undefined;
  }
  const access = await exec.worker();
  const resolvedParent =
    !candidate.parentContextId && !candidate.parentCandidateId ? appPathParent(item.bundle, candidate.path) : undefined;
  if (childConnectorMissing) {
    if (resolvedParent) {
      const chain = ancestorChain(item.bundle, candidate.path, exec.directory);
      for (const mod of [...new Set(chain.map(step => step.module))]) {
        let modConnectorMissing = false;
        try {
          exec.host.options.checkRequester?.(exec.context, mod, mod === candidate.module ? 'write' : 'read');
        } catch (err) {
          if (err instanceof JobWaitError && err.status === 'waiting_permission') modConnectorMissing = true;
          else throw err;
        }
        if (modConnectorMissing || !access.modules?.includes(mod)) {
          exec.addPermissionWait(mod, mod === candidate.module ? 'write' : 'read', connectorName);
        }
      }
    }
    exec.addPermissionWait(candidate.module, 'write', connectorName);
    return { waited: true };
  }
  const waited = resolvedParent
    ? await resolveNestedAccessAndParent(ctx, candidate, resolvedParent, access, connectorName)
    : await checkTopLevelAccess(ctx, candidate, access, connectorName);
  return waited ? { waited: true } : { waited: false, access, connectorName };
}
