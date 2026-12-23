import type { BackgroundDataRecord } from '@briand/shared/background-data';
import type { DirectoryModule } from '@briand/shared/module-directory';
import { canonicalJson } from '@briand/shared/record-schema';
import type { CaptureCandidate, CaptureReview } from '@briand/shared/workspace-protocol';
import { JobExecutionError } from '../background-job-runner.js';
import { assertCandidateSafety } from './policy-helpers.js';
import {
  commitReceiptAndResult,
  markReviewCommitted,
  restageRecordConflict,
  stageReviewProposal,
} from './reviews-receipts.js';
import { hash, type CandidateExecutionContext, type ResolvedCandidate } from './types.js';
import { findDeletableDescriptor } from './validation.js';

async function resolveDeleteTarget(
  exec: CandidateExecutionContext,
  candidate: CaptureCandidate,
  reviewId: string,
  review: CaptureReview | undefined,
  reviewRecord: BackgroundDataRecord | undefined,
  first: boolean,
): Promise<ResolvedCandidate | undefined> {
  let resolved: ResolvedCandidate | undefined = exec.checkpoint.resolved[candidate.id];
  const candidateDigest = hash(
    canonicalJson({
      operation: 'delete',
      recordId: candidate.recordId,
      expectedDataCid: candidate.expectedDataCid ?? null,
    }),
  );
  // Always re-verify when approved against a specific reviewedDataCid (`expectedDataCid`) or
  // when following another candidate in the lane so retries never silently delete concurrent edits.
  if (resolved?.candidateDigest !== candidateDigest || !first || candidate.expectedDataCid) resolved = undefined;
  if (resolved) return resolved;

  const target = await exec.host.readRecordById(
    exec.owner,
    candidate.module,
    candidate.path,
    candidate.recordId!,
    exec.context,
    candidate.parentContextId,
  );
  if (!target) {
    await markReviewCommitted(
      exec,
      review,
      reviewId,
      reviewRecord,
      candidate.recordId,
      `review-delete-missing:${candidate.id}`,
    );
    exec.checkpoint.results.push({
      candidateId: candidate.id,
      module: candidate.module,
      path: candidate.path,
      recordId: candidate.recordId,
      status: 'deleted',
    });
    exec.context.checkpoint('capturing', exec.checkpoint);
    return undefined;
  }

  if (candidate.expectedDataCid && target.dataCid !== candidate.expectedDataCid) {
    await restageRecordConflict(exec, {
      reviewId,
      reviewRecord,
      candidate: { ...candidate, operation: 'delete' },
      refreshed: target,
      operationPrefix: 'review-delete-stale',
      reason: 'This record changed since it was reviewed. Confirm before removing its latest version.',
    });
    return undefined;
  }

  resolved = {
    candidateDigest,
    data: target.data,
    before: target.data,
    recordId: target.id,
    expectedDataCid: target.dataCid,
    ...(target.contextId ? { contextId: target.contextId } : {}),
  };
  exec.checkpoint.resolved[candidate.id] = resolved;
  exec.context.checkpoint('resolved', exec.checkpoint);
  return resolved;
}

async function commitDeleteAndReceipt(
  exec: CandidateExecutionContext,
  candidate: CaptureCandidate,
  resolved: ResolvedCandidate,
  reviewId: string,
  review: CaptureReview | undefined,
  reviewRecord: BackgroundDataRecord | undefined,
): Promise<void> {
  await assertCandidateSafety(exec, 'delete', { ...candidate, recordId: resolved.recordId }, resolved.before);

  let deleted;
  try {
    deleted = await exec.host.options.data(
      exec.owner,
      {
        operation: 'delete',
        module: candidate.module,
        path: candidate.path,
        operationId: `capture-delete:${candidate.id}:${hash(resolved.expectedDataCid ?? '').slice(0, 16)}`,
        recordId: resolved.recordId!,
        expectedDataCid: resolved.expectedDataCid!,
      },
      exec.context,
    );
  } catch (error) {
    if ((error as { code?: string }).code !== 'BACKGROUND_RECORD_CONFLICT') throw error;
    await restageRecordConflict(exec, {
      reviewId,
      reviewRecord,
      candidate: { ...candidate, operation: 'delete', data: resolved.data },
      refreshTargetId: candidate.recordId,
      operationPrefix: 'review-delete-changed',
      reason: 'This record changed while deleting. Confirm before removing its latest version.',
    });
    return;
  }

  if (!deleted.deleted)
    throw new JobExecutionError('UNCONFIRMED_DWN_WRITE', 'The DWN has not confirmed deleting this record.');

  const parentContextId =
    candidate.parentContextId ??
    (resolved.contextId && resolved.contextId.includes('/')
      ? resolved.contextId.split('/').slice(0, -1).join('/')
      : undefined);
  await commitReceiptAndResult(exec, {
    candidate,
    operation: 'delete',
    recordId: resolved.recordId!,
    parentContextId,
    contextId: resolved.contextId,
    before: resolved.before,
    after: null,
    reviewId,
    review,
    reviewRecord,
  });
}

export async function processDeleteCandidate(
  exec: CandidateExecutionContext,
  item: DirectoryModule,
  candidate: CaptureCandidate,
  reviewId: string,
  review: CaptureReview | undefined,
  reviewRecord: BackgroundDataRecord | undefined,
  first: boolean,
): Promise<void> {
  if (!findDeletableDescriptor(item.bundle, candidate.path)) {
    throw new JobExecutionError(
      'SPECIALIZED_MODULE_REQUIRED',
      item.bundle.workflow || `${item.bundle.label} records need their own app; Briand cannot remove them from a chat.`,
      false,
    );
  }
  if (exec.context.lease.job.origin?.channel === 'mcp') {
    throw new JobExecutionError(
      'CONNECTOR_DELETE_FORBIDDEN',
      'Connected tools cannot delete personal records; remove them directly in Briand.',
      false,
    );
  }
  if (!(await exec.hasDeleteAccess(candidate.module))) {
    exec.addPermissionWait(candidate.module, 'delete');
    return;
  }
  if (!candidate.recordId) throw new JobExecutionError('INVALID_CAPTURE', 'Choose the record to delete.', false);

  const resolved = await resolveDeleteTarget(exec, candidate, reviewId, review, reviewRecord, first);
  if (!resolved) return;

  if (!review || review.status === 'pending') {
    await stageReviewProposal(exec, {
      reviewId,
      reviewRecord,
      candidate: { ...candidate, operation: 'delete', data: resolved.data },
      reviewedDataCid: resolved.expectedDataCid,
      reason: 'Confirm before removing this record from your Enbox Node.',
      operationId: `review-delete:${candidate.id}:${hash(resolved.expectedDataCid ?? '').slice(0, 12)}`,
      waitCode: 'CAPTURE_DELETE_CONFIRMATION',
    });
    return;
  }

  await commitDeleteAndReceipt(exec, candidate, resolved, reviewId, review, reviewRecord);
}
