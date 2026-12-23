import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { captureDescriptors, captureReadablePaths, type DirectoryModule } from '@briand/shared/module-directory';
import { canonicalJson } from '@briand/shared/record-schema';
import type { CaptureCandidate, CaptureReceipt, CaptureReview } from '@briand/shared/workspace-protocol';
import { JobExecutionError } from '../background-job-runner.js';
import { markReviewCommitted, stageReviewProposal } from './reviews-receipts.js';
import { asData, hash, safetyKey, type CandidateExecutionContext, type ResolvedCandidate } from './types.js';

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
    delete exec.checkpoint.resolved[candidate.id];
    exec.context.checkpoint('record_changed', exec.checkpoint);
    await stageReviewProposal(exec, {
      reviewId,
      reviewRecord,
      candidate: { ...candidate, operation: 'delete', data: target.data, expectedDataCid: target.dataCid },
      reviewedDataCid: target.dataCid,
      reason: 'This record changed since it was reviewed. Confirm before removing its latest version.',
      operationId: `review-delete-stale:${candidate.id}:${hash(target.dataCid).slice(0, 12)}:${exec.context.lease.generation}`,
      waitCode: 'CAPTURE_RECORD_CONFLICT',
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

async function writeDeleteReceiptAndResult(
  exec: CandidateExecutionContext,
  candidate: CaptureCandidate,
  resolved: ResolvedCandidate,
  reviewId: string,
  review: CaptureReview | undefined,
  reviewRecord: BackgroundDataRecord | undefined,
): Promise<void> {
  const parentContextId =
    candidate.parentContextId ??
    (resolved.contextId && resolved.contextId.includes('/')
      ? resolved.contextId.split('/').slice(0, -1).join('/')
      : undefined);
  const receipt: CaptureReceipt = {
    schemaVersion: 1,
    operationId: candidate.id,
    operation: 'delete',
    module: candidate.module,
    path: candidate.path,
    recordId: resolved.recordId!,
    ...(parentContextId ? { parentContextId } : {}),
    before: resolved.before,
    after: null,
    evidence: candidate.evidence,
    createdAt: exec.context.lease.job.createdAt,
  };
  await exec.host.upsert(
    exec.owner,
    'receipt',
    candidate.id,
    asData(receipt),
    `capture-delete-receipt:${candidate.id}`,
    exec.context,
    exec.isFreshReceiptWrite ? null : undefined,
  );
  await markReviewCommitted(
    exec,
    review,
    reviewId,
    reviewRecord,
    resolved.recordId,
    `review-delete-committed:${candidate.id}`,
  );
  exec.checkpoint.results.push({
    candidateId: candidate.id,
    module: candidate.module,
    path: candidate.path,
    recordId: resolved.recordId,
    ...(resolved.contextId ? { contextId: resolved.contextId } : {}),
    status: 'deleted',
  });
  exec.context.checkpoint('capturing', exec.checkpoint);
}

async function commitDeleteAndReceipt(
  exec: CandidateExecutionContext,
  candidate: CaptureCandidate,
  resolved: ResolvedCandidate,
  reviewId: string,
  review: CaptureReview | undefined,
  reviewRecord: BackgroundDataRecord | undefined,
): Promise<void> {
  if (
    exec.host.options.safety &&
    !exec.options.preVetted &&
    !exec.safetyPrechecked.has(safetyKey('delete', candidate.id, resolved.before))
  ) {
    const verdict = await exec.host.options.safety.check({
      stage: 'tool',
      intent:
        "authorized_first_party_user_record_delete: remove the authenticated owner's confirmed record from their encrypted DWN.",
      content: {
        operation: 'delete',
        module: candidate.module,
        path: candidate.path,
        recordId: resolved.recordId,
        data: resolved.before,
        source: candidate.evidence,
      },
      signal: exec.context.signal,
    });
    if (!verdict.allowed)
      throw new JobExecutionError(
        'CAPTURE_POLICY_BLOCKED',
        'This deletion could not pass the hosted policy checks.',
        false,
      );
  }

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
    delete exec.checkpoint.resolved[candidate.id];
    exec.context.checkpoint('record_changed', exec.checkpoint);
    const refreshed = candidate.recordId
      ? await exec.host.readRecordById(
          exec.owner,
          candidate.module,
          candidate.path,
          candidate.recordId,
          exec.context,
          candidate.parentContextId,
        )
      : undefined;
    await stageReviewProposal(exec, {
      reviewId,
      reviewRecord,
      candidate: {
        ...candidate,
        operation: 'delete',
        data: refreshed?.data ?? resolved.data,
        expectedDataCid: refreshed?.dataCid,
      },
      reviewedDataCid: refreshed?.dataCid,
      reason: 'This record changed while deleting. Confirm before removing its latest version.',
      operationId: `review-delete-changed:${candidate.id}:${hash(refreshed?.dataCid ?? 'missing').slice(0, 12)}:${exec.context.lease.generation}`,
      waitCode: 'CAPTURE_RECORD_CONFLICT',
    });
    return;
  }

  if (!deleted.deleted)
    throw new JobExecutionError('UNCONFIRMED_DWN_WRITE', 'The DWN has not confirmed deleting this record.');
  await writeDeleteReceiptAndResult(exec, candidate, resolved, reviewId, review, reviewRecord);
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
  const deletePath =
    captureDescriptors(item.bundle).find(p => p.path === candidate.path) ??
    captureReadablePaths(item.bundle).find(p => p.path === candidate.path);
  if (!deletePath || deletePath.role || !deletePath.encrypted) {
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
