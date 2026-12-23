import type { BackgroundDataRecord, BackgroundDataResult } from '@briand/shared/background-data';
import type { PortableFileRef } from '@briand/shared/files-protocol';
import type { DirectoryModule } from '@briand/shared/module-directory';
import { canonicalJson } from '@briand/shared/record-schema';
import type { CaptureCandidate, CapturePolicy, CaptureReview } from '@briand/shared/workspace-protocol';
import { JobExecutionError } from '../background-job-runner.js';
import { completeDateTimes } from '../record-repair.js';
import { checkAccessAndPlacement, type SaveContext } from './candidate-access.js';
import {
  autoLinkSourceAttachments,
  checkFileRequestsGate,
  promoteFileLinks,
  promoteKeepOriginalFiles,
} from './files.js';
import { validateRecordReferences } from './links.js';
import { assertCandidateSafety, evaluateCandidateReviewPolicy, requiredFileAccess } from './policy-helpers.js';
import {
  commitReceiptAndResult,
  markReviewCommitted,
  restageRecordConflict,
  stageReviewProposal,
} from './reviews-receipts.js';
import { hash, toValidationIssues, type CandidateExecutionContext, type ResolvedCandidate } from './types.js';
import { findWritableDescriptor } from './validation.js';

function candidateWithResolvedUpdate(candidate: CaptureCandidate, resolved: ResolvedCandidate): CaptureCandidate {
  if (!resolved.before) return candidate;
  return {
    ...candidate,
    operation: candidate.operation ?? 'update',
    ...(resolved.recordId ? { recordId: resolved.recordId } : {}),
    data: resolved.data,
  };
}

function matchExistingRecords(
  item: DirectoryModule,
  candidate: CaptureCandidate,
  resolvedExisting: BackgroundDataRecord[],
): BackgroundDataRecord[] {
  // Identity-key matching is strictly internal to Briand-created imported custom modules
  // for multi-table batch staging. Built-in Enbox modules rely on read-before-write recordId lookup.
  const identityFields = item.bundle.source === 'imported' ? (item.capture.identityFields?.[candidate.path] ?? []) : [];
  if (candidate.recordId) return resolvedExisting.filter(record => record.id === candidate.recordId);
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
  await restageRecordConflict(exec, {
    reviewId,
    reviewRecord,
    candidate,
    refreshed: guardedTarget,
    retainedFiles,
    operationPrefix: 'review-stale',
    reason: guardedTarget
      ? 'This record changed since it was last read or reviewed. Confirm against its latest version before saving.'
      : 'The target record no longer exists. Read the latest records before applying changes.',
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
    resolved = {
      candidateDigest,
      data: completeDateTimes(
        target && !candidate.replaceData ? { ...target.data, ...candidate.data } : { ...candidate.data },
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
  const { needsReview, reasons } = evaluateCandidateReviewPolicy({
    exec,
    item,
    candidate,
    policy,
    data: candidate.data,
    valid,
  });
  const needsInitialReview = (!review || review.status === 'pending') && needsReview;
  if (!needsInitialReview) return false;

  const reviewRequiredAccess = requiredFileAccess(candidate.fileLinks, access.modules, { includeFileRead: false });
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

  // Validate owner-local horizontal Enbox RecordReferences against live DWN records right before commit.
  const linkIssues = validation.valid
    ? await validateRecordReferences(exec.host, exec.owner, resolved.data, access.modules ?? [], exec.context)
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

async function commitRecordAndReceipt(
  ctx: SaveContext,
  candidate: CaptureCandidate,
  resolved: ResolvedCandidate,
  retainedFiles: PortableFileRef[],
): Promise<void> {
  const { exec, reviewId, review, reviewRecord } = ctx;
  await assertCandidateSafety(exec, 'save', candidate, resolved.data);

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
    await restageRecordConflict(exec, {
      reviewId,
      reviewRecord,
      candidate,
      refreshTargetId: resolved.recordId ?? candidate.recordId,
      fallbackBefore: resolved.before,
      retainedFiles,
      operationPrefix: 'review-changed',
      reason: retainedFiles.length
        ? 'This record changed while saving. Your approved file was safely retained in Files — review the fields again before applying them to the latest version.'
        : 'This record changed while saving. Review the fields again before applying them to its latest version.',
    });
    return;
  }

  if (!committed.committed || !committed.recordId)
    throw new JobExecutionError('UNCONFIRMED_DWN_WRITE', 'The DWN has not confirmed the captured record.');

  const contextId = candidate.parentContextId
    ? `${candidate.parentContextId}/${committed.recordId}`
    : committed.recordId;
  await commitReceiptAndResult(exec, {
    candidate,
    operation: resolved.before ? 'update' : 'create',
    recordId: committed.recordId,
    parentContextId: candidate.parentContextId,
    contextId,
    before: resolved.before,
    after: resolved.data,
    afterDataCid: committed.dataCid,
    reviewId,
    review,
    reviewRecord,
  });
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
  const path = findWritableDescriptor(item.bundle, initialCandidate.path);
  if (!path) {
    throw new JobExecutionError(
      'SPECIALIZED_MODULE_REQUIRED',
      item.bundle.workflow || `${item.bundle.label} records need their own app; Briand cannot save them from a chat.`,
      false,
    );
  }
  const ctx: SaveContext = { exec, item, path, original, policy, reviewId, review, reviewRecord };

  let candidate = autoLinkSourceAttachments(initialCandidate, path.schema);
  const accessCheck = await checkAccessAndPlacement(ctx, candidate);
  if (accessCheck.waited) return;

  if (await checkFileRequestsGate(exec, candidate, reviewId, review, reviewRecord)) return;

  const retainedFiles: PortableFileRef[] = [];
  const promoted = await promoteFileLinks(
    exec,
    item,
    policy,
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
      replaceData: candidate.replaceData ?? false,
    }),
  );
  const resolved = await resolveExistingAndConflicts(ctx, candidate, candidateDigest, retainedFiles, first);
  if (!resolved) return;

  if (await checkReviewAndValidation(ctx, candidate, accessCheck.access, resolved, candidateDigest)) return;

  await commitRecordAndReceipt(ctx, candidate, resolved, retainedFiles);
}
