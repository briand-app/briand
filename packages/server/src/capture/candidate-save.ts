import { ATTACHMENT_PROTOCOL_URI } from '@briand/shared/attachment-protocol';
import type { BackgroundDataRecord, BackgroundDataResult } from '@briand/shared/background-data';
import { FILES_PROTOCOL_URI, type PortableFileRef } from '@briand/shared/files-protocol';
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
import type { CaptureCandidate, CapturePolicy, CaptureReceipt, CaptureReview } from '@briand/shared/workspace-protocol';
import { JobExecutionError, JobWaitError } from '../background-job-runner.js';
import { completeDateTimes } from '../record-repair.js';
import { WATCHLIST_MODULE, WATCHLIST_STOCK_PATH } from '../record-requests.js';
import {
  autoLinkSourceAttachments,
  checkFileRequestsGate,
  promoteFileLinks,
  promoteKeepOriginalFiles,
} from './files.js';
import { ancestorChain, resolveParentChain, validateRecordReferences, validateTypedLinks } from './links.js';
import { isExcerptSupported } from './parsing.js';
import { markReviewCommitted, stageReviewProposal } from './reviews-receipts.js';
import {
  asData,
  extractPermissionRequest,
  hash,
  mergeAccessLevel,
  safetyKey,
  toValidationIssues,
  type AccessLevel,
  type CandidateExecutionContext,
  type ResolvedCandidate,
} from './types.js';

type RawCapturePathDescriptor = ReturnType<typeof captureDescriptors>[number];
type CapturePathDescriptor = RawCapturePathDescriptor & { schema: NonNullable<RawCapturePathDescriptor['schema']> };

interface SaveContext {
  exec: CandidateExecutionContext;
  item: DirectoryModule;
  path: CapturePathDescriptor;
  original: CaptureCandidate;
  policy: CapturePolicy | undefined;
  reviewId: string;
  review: CaptureReview | undefined;
  reviewRecord: BackgroundDataRecord | undefined;
}

function candidateWithResolvedUpdate(candidate: CaptureCandidate, resolved: ResolvedCandidate): CaptureCandidate {
  if (!resolved.before) return candidate;
  return {
    ...candidate,
    operation: candidate.operation ?? 'update',
    ...(resolved.recordId ? { recordId: resolved.recordId } : {}),
    data: resolved.data,
  };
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

async function checkAccessAndPlacement(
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

function matchExistingRecords(
  item: DirectoryModule,
  candidate: CaptureCandidate,
  resolvedExisting: BackgroundDataRecord[],
): BackgroundDataRecord[] {
  // Identity-key matching is strictly internal to Briand-created imported custom modules
  // for multi-table batch staging. Built-in Enbox modules rely on read-before-write recordId lookup,
  // plus post-approval symbol deduplication for stock-watchlists when proposed before wallet access.
  const identityFields = item.bundle.source === 'imported' ? (item.capture.identityFields?.[candidate.path] ?? []) : [];
  const watchlistSymbol =
    !candidate.recordId &&
    candidate.module === WATCHLIST_MODULE &&
    candidate.path === WATCHLIST_STOCK_PATH &&
    typeof candidate.data.symbol === 'string' &&
    candidate.data.symbol.trim()
      ? candidate.data.symbol.trim().toUpperCase()
      : undefined;
  if (candidate.recordId) return resolvedExisting.filter(record => record.id === candidate.recordId);
  if (watchlistSymbol) {
    return resolvedExisting.filter(
      record => typeof record.data.symbol === 'string' && record.data.symbol.trim().toUpperCase() === watchlistSymbol,
    );
  }
  if (
    identityFields.length &&
    identityFields.every(field => candidate.data[field] !== undefined && candidate.data[field] !== '')
  ) {
    return resolvedExisting.filter(record =>
      identityFields.every(field => canonicalJson(record.data[field] ?? null) === canonicalJson(candidate.data[field])),
    );
  }
  return [];
}

async function checkExpectedDataCidGuard(
  ctx: SaveContext,
  candidate: CaptureCandidate,
  resolvedExisting: BackgroundDataRecord[],
  retainedFiles: PortableFileRef[],
): Promise<boolean> {
  const { exec, reviewId, reviewRecord } = ctx;
  if (!candidate.expectedDataCid || !candidate.recordId) return false;
  const guardedTarget = resolvedExisting.find(r => r.id === candidate.recordId);
  if (guardedTarget && guardedTarget.dataCid === candidate.expectedDataCid) return false;
  delete exec.checkpoint.resolved[candidate.id];
  exec.context.checkpoint('record_changed', exec.checkpoint);
  const reason = guardedTarget
    ? 'This record changed since it was last read or reviewed. Confirm against its latest version before saving.'
    : 'The target record no longer exists. Read the latest records before applying changes.';
  await stageReviewProposal(exec, {
    reviewId,
    reviewRecord,
    candidate: { ...candidate, expectedDataCid: guardedTarget?.dataCid },
    before: guardedTarget?.data,
    reviewedDataCid: guardedTarget?.dataCid,
    retainedFiles: retainedFiles.length ? retainedFiles : undefined,
    reason,
    operationId: `review-stale:${candidate.id}:${hash(guardedTarget?.dataCid ?? 'missing').slice(0, 12)}:${exec.context.lease.generation}`,
    waitCode: 'CAPTURE_RECORD_CONFLICT',
  });
  return true;
}

async function resolveExistingAndConflicts(
  ctx: SaveContext,
  candidate: CaptureCandidate,
  candidateDigest: string,
  retainedFiles: PortableFileRef[],
  first: boolean,
): Promise<ResolvedCandidate | undefined> {
  const { exec, item, path, reviewId, review, reviewRecord } = ctx;
  let resolved: ResolvedCandidate | undefined = exec.checkpoint.resolved[candidate.id];
  // A record that follows a look-alike is worked out afresh, so it sees what the one before it saved. What
  // was worked out on an earlier pass (before either existed) would save the same thing twice.
  // Guarded edits also re-verify their expectedDataCid on resume/restart so concurrent edits during review are blocked.
  if (resolved?.candidateDigest !== candidateDigest || !first || candidate.expectedDataCid) resolved = undefined;
  if (!resolved) {
    const resolvedExisting = candidate.recordId
      ? await exec.host
          .readRecordById(
            exec.owner,
            candidate.module,
            candidate.path,
            candidate.recordId,
            exec.context,
            candidate.parentContextId,
          )
          .then(r => (r ? [r] : []))
      : await exec.collection(candidate, first);
    // Plan 15: Verify expectedDataCid BEFORE duplicate shortcut, field merge, or inferred resolution.
    if (await checkExpectedDataCidGuard(ctx, candidate, resolvedExisting, retainedFiles)) return undefined;

    const exact = resolvedExisting.find(record => canonicalJson(record.data) === canonicalJson(candidate.data));
    if (exact && (!candidate.recordId || candidate.recordId === exact.id)) {
      await markReviewCommitted(exec, review, reviewId, reviewRecord, exact.id, `review-duplicate:${candidate.id}`);
      exec.checkpoint.results.push({
        candidateId: candidate.id,
        module: candidate.module,
        path: candidate.path,
        recordId: exact.id,
        ...(exact.contextId ? { contextId: exact.contextId } : {}),
        status: 'duplicate',
      });
      exec.context.checkpoint('capturing', exec.checkpoint);
      return undefined;
    }
    const matches = matchExistingRecords(item, candidate, resolvedExisting);
    if (matches.length > 1 || (candidate.recordId && matches.length !== 1)) {
      await stageReviewProposal(exec, {
        reviewId,
        reviewRecord,
        candidate,
        reason:
          'Several records match, or the earlier target is no longer available. Choose which record to update, or correct the fields.',
        recordChoices: matches.map(record => ({
          recordId: record.id,
          label: `${String(record.data.title ?? record.data.name ?? record.data.symbol ?? record.id).slice(0, 100)} · ${record.updatedAt}`,
        })),
        operationId: proposal => `review-conflict:${candidate.id}:${hash(canonicalJson(proposal)).slice(0, 16)}`,
        waitCode: 'CAPTURE_RECORD_CONFLICT',
      });
      return undefined;
    }
    const target = matches[0];
    const changes = { ...candidate.data };
    if (target) {
      for (const field of candidate.defaultedFields ?? []) {
        if (Object.hasOwn(target.data, field)) delete changes[field];
      }
    }
    resolved = {
      candidateDigest,
      data: completeDateTimes(
        target && !candidate.replaceData ? { ...target.data, ...changes } : changes,
        path.schema,
        exec.input.timeZone,
      ),
      ...(target
        ? {
            before: target.data,
            recordId: target.id,
            expectedDataCid: target.dataCid,
            ...(target.contextId ? { contextId: target.contextId } : {}),
          }
        : {}),
    };
    exec.checkpoint.resolved[candidate.id] = resolved;
    exec.context.checkpoint('resolved', exec.checkpoint);
  }
  if (resolved.before && canonicalJson(resolved.before) === canonicalJson(resolved.data)) {
    await markReviewCommitted(
      exec,
      review,
      reviewId,
      reviewRecord,
      resolved.recordId,
      `review-unchanged:${candidate.id}`,
    );
    exec.checkpoint.results.push({
      candidateId: candidate.id,
      module: candidate.module,
      path: candidate.path,
      recordId: resolved.recordId,
      ...(resolved.contextId ? { contextId: resolved.contextId } : {}),
      status: 'duplicate',
    });
    exec.context.checkpoint('capturing', exec.checkpoint);
    return undefined;
  }
  return resolved;
}

async function stageInitialReviewIfNeeded(
  ctx: SaveContext,
  candidate: CaptureCandidate,
  access: BackgroundDataResult,
  resolved: ResolvedCandidate,
  valid: boolean,
  schemaIssues: ReturnType<typeof toValidationIssues>,
): Promise<boolean> {
  const { exec, item, policy, reviewId, review, reviewRecord } = ctx;
  const evidenceSupported = isExcerptSupported(exec.input.text, candidate.evidence.excerpt);
  // A direct, explicit save request authorizes this one routine write; it
  // does not opt the module into future automatic extraction. An explicit
  // review/disabled policy and all sensitive/ambiguous checks still apply.
  const automatic =
    !exec.options.requireReview &&
    !candidate.requireReview &&
    ((exec.options.directRequest === true && (!policy || policy.mode === 'requested')) ||
      (policy?.mode === 'automatic' && policy.moduleFingerprint === hash(moduleFingerprintSource(item.bundle))));
  const hasUncertainFields = Boolean(candidate.uncertainFields?.length);
  const needsInitialReview =
    (!review || review.status === 'pending') &&
    (!valid ||
      exec.options.requireReview ||
      candidate.requireReview ||
      hasUncertainFields ||
      !automatic ||
      candidate.ambiguous ||
      candidate.confidence < 0.9 ||
      !evidenceSupported ||
      hasSensitiveFields(candidate.data, item.capture));
  if (!needsInitialReview) return false;

  const reasons = [
    ...(!valid ? ['Some fields do not match the module schema.'] : []),
    ...(hasUncertainFields
      ? ['Some extracted fields have low confidence — double-check the highlighted values before saving.']
      : []),
    ...(candidate.requireReview
      ? ['Confirm this edit against the latest record before saving.']
      : exec.options.requireReview
        ? ['Confirm these initial records for your new collection before saving.']
        : !automatic
          ? ['Automatic saving is not enabled for this module version.']
          : []),
    ...(candidate.ambiguous || candidate.confidence < 0.9 || !evidenceSupported
      ? ['The source or interpretation needs confirmation.']
      : []),
    ...(hasSensitiveFields(candidate.data, item.capture) ? ['This change contains sensitive data.'] : []),
  ];
  const reviewRequiredAccess: Record<string, AccessLevel> = {};
  if (candidate.fileLinks?.some(link => link.kind === 'attachment')) {
    if (!access.modules?.includes(ATTACHMENT_PROTOCOL_URI))
      mergeAccessLevel(reviewRequiredAccess, ATTACHMENT_PROTOCOL_URI, 'read');
    if (!access.modules?.includes(FILES_PROTOCOL_URI))
      mergeAccessLevel(reviewRequiredAccess, FILES_PROTOCOL_URI, 'write');
  }
  const hasRequiredAccess = Object.keys(reviewRequiredAccess).length > 0;
  await stageReviewProposal(exec, {
    reviewId,
    reviewRecord,
    candidate: candidateWithResolvedUpdate(candidate, resolved),
    reason: reasons.join(' '),
    before: resolved.before,
    reviewedDataCid: resolved.expectedDataCid,
    validationIssues: schemaIssues.length ? schemaIssues : undefined,
    requiredAccess: hasRequiredAccess ? reviewRequiredAccess : undefined,
    operationId: `review:${candidate.id}`,
    waitCode: 'CAPTURE_REVIEW_REQUIRED',
    waitIssues: schemaIssues.length ? schemaIssues : undefined,
    waitRequiredAccess: hasRequiredAccess ? reviewRequiredAccess : undefined,
  });
  return true;
}

async function checkReviewAndValidation(
  ctx: SaveContext,
  candidate: CaptureCandidate,
  access: BackgroundDataResult,
  resolved: ResolvedCandidate,
  candidateDigest: string,
): Promise<boolean> {
  const { exec, item, path, reviewId, review, reviewRecord } = ctx;
  const validation = await exec.validate(path.schema, item.bundle.schemas, resolved.data);
  const schemaIssues = !validation.valid ? toValidationIssues(validation.errors) : [];
  if (await stageInitialReviewIfNeeded(ctx, candidate, access, resolved, validation.valid, schemaIssues)) return true;

  // Validate compiled typed foreign keys ($comment: "briand-ref:...") and horizontal
  // Enbox RecordReferences against live DWN records right before commit.
  const linkIssues = validation.valid
    ? [
        ...(await validateTypedLinks(
          exec.host,
          exec.owner,
          item.bundle,
          candidate.path,
          path.schema,
          resolved.data,
          exec.context,
        )),
        ...(await validateRecordReferences(exec.host, exec.owner, resolved.data, access.modules ?? [], exec.context)),
      ]
    : [];
  const combinedIssues = [...schemaIssues, ...linkIssues];
  if (!validation.valid || linkIssues.length > 0) {
    if (review) {
      const invalidReason = linkIssues.length
        ? linkIssues.map(i => i.message).join(' ')
        : 'Correct the fields to match this module before saving.';
      await stageReviewProposal(exec, {
        reviewId,
        reviewRecord,
        baseReview: review,
        candidate: candidateWithResolvedUpdate(candidate, resolved),
        reason: invalidReason,
        before: resolved.before,
        validationIssues: combinedIssues.length ? combinedIssues : undefined,
        operationId: `review-invalid:${candidate.id}:${candidateDigest}:${hash(canonicalJson(combinedIssues)).slice(0, 12)}`,
        waitCode: 'CAPTURE_SCHEMA_INVALID',
        waitIssues: combinedIssues,
      });
      return true;
    }
    throw new JobExecutionError(
      'CAPTURE_INVALID_REFERENCE',
      combinedIssues.map(i => `${i.path}: ${i.message}`).join(' ') || 'Record failed schema or reference validation.',
      false,
    );
  }
  return false;
}

async function assertSaveSafety(
  exec: CandidateExecutionContext,
  candidate: CaptureCandidate,
  resolvedData: Record<string, unknown>,
): Promise<void> {
  if (
    !exec.host.options.safety ||
    exec.options.preVetted ||
    exec.safetyPrechecked.has(safetyKey('save', candidate.id, resolvedData))
  ) {
    return;
  }
  const verdict = await exec.host.options.safety.check({
    stage: 'tool',
    intent:
      "authorized_first_party_user_record_draft: save the authenticated owner's supported facts to their encrypted DWN under their module consent policy.",
    content: {
      module: candidate.module,
      path: candidate.path,
      data: resolvedData,
      source: candidate.evidence,
    },
    signal: exec.context.signal,
  });
  if (!verdict.allowed)
    throw new JobExecutionError(
      'CAPTURE_POLICY_BLOCKED',
      'This record could not pass the hosted policy checks.',
      false,
    );
}

async function commitRecordAndReceipt(
  ctx: SaveContext,
  candidate: CaptureCandidate,
  resolved: ResolvedCandidate,
  retainedFiles: PortableFileRef[],
): Promise<void> {
  const { exec, reviewId, review, reviewRecord } = ctx;
  await assertSaveSafety(exec, candidate, resolved.data);

  let committed;
  try {
    committed = await exec.host.options.data(
      exec.owner,
      {
        operation: 'commit',
        module: candidate.module,
        path: candidate.path,
        operationId: `capture:${candidate.id}:${hash(resolved.expectedDataCid ?? 'create').slice(0, 16)}`,
        data: resolved.data,
        ...(candidate.parentContextId ? { parentContextId: candidate.parentContextId } : {}),
        ...(resolved.recordId ? { recordId: resolved.recordId, expectedDataCid: resolved.expectedDataCid } : {}),
      },
      exec.context,
    );
  } catch (error) {
    if ((error as { code?: string }).code !== 'BACKGROUND_RECORD_CONFLICT') throw error;
    delete exec.checkpoint.resolved[candidate.id];
    exec.context.checkpoint('record_changed', exec.checkpoint);
    await stageReviewProposal(exec, {
      reviewId,
      reviewRecord,
      candidate,
      before: resolved.before,
      retainedFiles: retainedFiles.length ? retainedFiles : undefined,
      reason: retainedFiles.length
        ? 'This record changed while saving. Your approved file was safely retained in Files — review the fields again before applying them to the latest version.'
        : 'This record changed while saving. Review the fields again before applying them to its latest version.',
      operationId: `review-changed:${candidate.id}:${exec.context.lease.generation}`,
      waitCode: 'CAPTURE_RECORD_CONFLICT',
    });
    return;
  }

  if (!committed.committed || !committed.recordId)
    throw new JobExecutionError('UNCONFIRMED_DWN_WRITE', 'The DWN has not confirmed the captured record.');

  const committedAt = new Date().toISOString();
  const receipt: CaptureReceipt = {
    schemaVersion: 1,
    operationId: candidate.id,
    operation: resolved.before ? 'update' : 'create',
    module: candidate.module,
    path: candidate.path,
    recordId: committed.recordId,
    ...(candidate.parentContextId ? { parentContextId: candidate.parentContextId } : {}),
    ...(resolved.before ? { before: resolved.before } : {}),
    after: resolved.data,
    afterDataCid: committed.dataCid,
    evidence: candidate.evidence,
    createdAt: exec.context.lease.job.createdAt,
  };
  await exec.host.upsert(
    exec.owner,
    'receipt',
    candidate.id,
    asData(receipt),
    `capture-receipt:${candidate.id}`,
    exec.context,
    exec.isFreshReceiptWrite ? null : undefined,
  );
  await markReviewCommitted(
    exec,
    review,
    reviewId,
    reviewRecord,
    committed.recordId,
    `review-committed:${candidate.id}`,
  );
  const contextId = candidate.parentContextId
    ? `${candidate.parentContextId}/${committed.recordId}`
    : committed.recordId;
  exec.checkpoint.results.push({
    candidateId: candidate.id,
    operationId: candidate.id,
    module: candidate.module,
    path: candidate.path,
    recordId: committed.recordId,
    contextId,
    operation: resolved.before ? 'update' : 'create',
    committedAt,
    status: 'saved',
  });
  exec.context.checkpoint('capturing', exec.checkpoint);
}

export async function processSaveCandidate(
  exec: CandidateExecutionContext,
  item: DirectoryModule,
  original: CaptureCandidate,
  initialCandidate: CaptureCandidate,
  policy: CapturePolicy | undefined,
  reviewId: string,
  review: CaptureReview | undefined,
  reviewRecord: BackgroundDataRecord | undefined,
  first: boolean,
): Promise<void> {
  const rawPath = captureDescriptors(item.bundle).find(entry => entry.path === initialCandidate.path);
  if (!rawPath?.supported || rawPath.role || !rawPath.encrypted || !rawPath.schema) {
    throw new JobExecutionError(
      'SPECIALIZED_MODULE_REQUIRED',
      item.bundle.workflow || `${item.bundle.label} records need their own app; Briand cannot save them from a chat.`,
      false,
    );
  }
  const path: CapturePathDescriptor = { ...rawPath, schema: rawPath.schema };
  const ctx: SaveContext = { exec, item, path, original, policy, reviewId, review, reviewRecord };

  let candidate = autoLinkSourceAttachments(initialCandidate, path.schema);
  const accessCheck = await checkAccessAndPlacement(ctx, candidate);
  if (accessCheck.waited) return;

  if (await checkFileRequestsGate(exec, candidate, reviewId, review, reviewRecord)) return;

  const retainedFiles: PortableFileRef[] = [];
  const promoted = await promoteFileLinks(
    exec,
    candidate,
    path.schema,
    accessCheck.access,
    accessCheck.connectorName,
    review,
    retainedFiles,
  );
  if (promoted.waited) return;
  candidate = promoted.candidate;

  if (
    await promoteKeepOriginalFiles(
      exec,
      candidate,
      review,
      accessCheck.access,
      accessCheck.connectorName,
      retainedFiles,
    )
  ) {
    return;
  }

  const candidateDigest = hash(
    canonicalJson({
      data: candidate.data,
      recordId: candidate.recordId ?? null,
      expectedDataCid: candidate.expectedDataCid ?? null,
      defaultedFields: candidate.defaultedFields ?? [],
      replaceData: candidate.replaceData ?? false,
    }),
  );
  const resolved = await resolveExistingAndConflicts(ctx, candidate, candidateDigest, retainedFiles, first);
  if (!resolved) return;

  if (await checkReviewAndValidation(ctx, candidate, accessCheck.access, resolved, candidateDigest)) return;

  await commitRecordAndReceipt(ctx, candidate, resolved, retainedFiles);
}
