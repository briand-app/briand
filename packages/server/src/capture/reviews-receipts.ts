import type { BackgroundDataRecord } from '@briand/shared/background-data';
import type { PortableFileRef } from '@briand/shared/files-protocol';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import {
  WORKSPACE_PROTOCOL_URI,
  type CaptureCandidate,
  type CaptureFileLink,
  type CaptureReceipt,
  type CaptureReview,
  type CaptureValidationIssue,
} from '@briand/shared/workspace-protocol';
import { JobExecutionError, type JobExecutionContext, type JobOutcome } from '../background-job-runner.js';
import { asData, hash, type AccessLevel, type CandidateExecutionContext, type CaptureHost } from './types.js';

interface StageReviewProposalParams {
  reviewId: string;
  reviewRecord: BackgroundDataRecord | undefined;
  candidate: CaptureCandidate;
  reason: string;
  operationId: string | ((proposal: CaptureReview) => string);
  waitCode: string;
  baseReview?: CaptureReview;
  before?: Record<string, unknown>;
  reviewedDataCid?: string;
  retainedFiles?: PortableFileRef[];
  recordChoices?: CaptureReview['recordChoices'];
  parentChoices?: CaptureReview['parentChoices'];
  validationIssues?: CaptureValidationIssue[];
  requiredAccess?: Record<string, AccessLevel>;
  waitIssues?: unknown;
  waitRequiredAccess?: Record<string, AccessLevel>;
}

export async function markReviewCommitted(
  exec: CandidateExecutionContext,
  review: CaptureReview | undefined,
  reviewId: string,
  reviewRecord: BackgroundDataRecord | undefined,
  committedRecordId: string | undefined,
  operationId: string,
): Promise<void> {
  if (!review) return;
  await exec.host.upsert(
    exec.owner,
    'review',
    reviewId,
    asData({
      ...review,
      status: 'committed',
      committedRecordId,
      updatedAt: exec.context.lease.job.createdAt,
    }),
    operationId,
    exec.context,
    reviewRecord ?? null,
  );
}

export async function stageReviewProposal(
  exec: CandidateExecutionContext,
  params: StageReviewProposalParams,
): Promise<void> {
  const now = exec.context.lease.job.createdAt;
  const proposal: CaptureReview = params.baseReview
    ? {
        ...params.baseReview,
        candidate: params.candidate,
        status: 'pending',
        reason: params.reason,
        ...(params.before ? { before: params.before } : {}),
        ...(params.validationIssues?.length ? { validationIssues: params.validationIssues } : {}),
        updatedAt: now,
      }
    : {
        schemaVersion: 1,
        reviewId: params.reviewId,
        jobId: exec.context.lease.job.id,
        candidate: params.candidate,
        reason: params.reason,
        ...(params.before ? { before: params.before } : {}),
        ...(params.reviewedDataCid ? { reviewedDataCid: params.reviewedDataCid } : {}),
        ...(params.retainedFiles?.length ? { retainedFiles: params.retainedFiles } : {}),
        ...(params.recordChoices ? { recordChoices: params.recordChoices } : {}),
        ...(params.parentChoices ? { parentChoices: params.parentChoices } : {}),
        ...(params.requiredAccess && Object.keys(params.requiredAccess).length
          ? { requiredAccess: params.requiredAccess }
          : {}),
        ...(params.validationIssues?.length ? { validationIssues: params.validationIssues } : {}),
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      };
  const operationId = typeof params.operationId === 'function' ? params.operationId(proposal) : params.operationId;
  await exec.host.upsert(
    exec.owner,
    'review',
    params.reviewId,
    asData(proposal),
    operationId,
    exec.context,
    params.reviewRecord ?? null,
  );
  exec.waitForReview(params.waitCode, proposal.reason, params.reviewId, params.waitIssues, params.waitRequiredAccess);
}

export async function listReviews(host: CaptureHost, owner: string): Promise<Array<CaptureReview & { id: string }>> {
  return (await host.listed(owner, WORKSPACE_PROTOCOL_URI, 'review')).map(record => ({
    ...(record.data as unknown as CaptureReview),
    id: record.id,
  }));
}

export async function decideReview(
  host: CaptureHost,
  owner: string,
  reviewId: string,
  decision: 'approved' | 'dismissed',
  requestId: string,
  editedData?: Record<string, unknown>,
  selectedRecordId?: string,
  selectedParentContextId?: string,
  attachedFileLinks?: CaptureFileLink[],
  keepOriginalFiles?: boolean,
): Promise<CaptureReview> {
  const record = (await host.records(owner, WORKSPACE_PROTOCOL_URI, 'review', undefined, { key: hash(reviewId) }))[0];
  if (!record) throw new JobExecutionError('REVIEW_NOT_FOUND', 'Review item not found.', false);
  const current = record.data as unknown as CaptureReview;
  if (selectedRecordId && !current.recordChoices?.some(choice => choice.recordId === selectedRecordId))
    throw new JobExecutionError('INVALID_REVIEW_TARGET', 'Choose one of the records offered for this review.', false);
  if (selectedParentContextId) {
    if (current.parentChoices?.length) {
      if (!current.parentChoices.some(choice => choice.contextId === selectedParentContextId)) {
        throw new JobExecutionError(
          'INVALID_REVIEW_PARENT',
          'Choose one of the parent records offered for this review.',
          false,
        );
      }
    } else if (selectedParentContextId !== current.candidate.parentContextId) {
      throw new JobExecutionError(
        'INVALID_REVIEW_PARENT',
        'This review already has a fixed parent record and cannot be moved.',
        false,
      );
    }
  }
  if (current.status === 'committed' || current.status === 'dismissed') return current;
  const hasNewFiles = Boolean(attachedFileLinks?.length);
  const keepChanged = keepOriginalFiles !== undefined && keepOriginalFiles !== current.candidate.keepOriginalFiles;
  if (
    !hasNewFiles &&
    !keepChanged &&
    current.status === decision &&
    (!selectedRecordId || selectedRecordId === current.candidate.recordId) &&
    (!selectedParentContextId || selectedParentContextId === current.candidate.parentContextId) &&
    (!editedData ||
      current.candidate.operation === 'delete' ||
      canonicalJson(editedData) === canonicalJson(current.candidate.data))
  )
    return current;
  const mergedFileLinks = (() => {
    if (!attachedFileLinks?.length) return current.candidate.fileLinks;
    const arrayFields = new Set(
      [...(current.candidate.fileLinks ?? []), ...attachedFileLinks]
        .filter(link => link.isArray)
        .map(link => link.field),
    );
    const linkKey = (link: CaptureFileLink) =>
      link.isArray || arrayFields.has(link.field) ? `${link.field}\0${link.targetRecordId}` : link.field;
    const byKey = new Map<string, CaptureFileLink>();
    for (const existing of current.candidate.fileLinks ?? []) byKey.set(linkKey(existing), existing);
    for (const attached of attachedFileLinks) byKey.set(linkKey(attached), attached);
    return [...byKey.values()].slice(0, 8);
  })();
  const fulfilledFields = new Set((mergedFileLinks ?? []).map(link => link.field));
  const remainingFileRequests = current.candidate.fileRequests?.filter(req => !fulfilledFields.has(req.field));
  const updatedCandidate: CaptureCandidate = {
    ...current.candidate,
    ...(editedData && current.candidate.operation !== 'delete' ? { data: editedData } : {}),
    ...(selectedRecordId ? { recordId: selectedRecordId } : {}),
    ...(selectedParentContextId ? { parentContextId: selectedParentContextId } : {}),
    ...(mergedFileLinks?.length ? { fileLinks: mergedFileLinks } : {}),
    ...(keepOriginalFiles !== undefined ? { keepOriginalFiles } : {}),
    ...(decision === 'approved' && current.reviewedDataCid ? { expectedDataCid: current.reviewedDataCid } : {}),
    ...(decision === 'approved' ? { requireReview: false } : {}),
  };
  if (decision === 'approved') delete updatedCandidate.uncertainFields;
  if (remainingFileRequests?.length) {
    updatedCandidate.fileRequests = remainingFileRequests;
  } else {
    delete updatedCandidate.fileRequests;
  }
  if (selectedParentContextId) delete updatedCandidate.needsPlacement;
  const next: CaptureReview = {
    ...current,
    status: decision,
    updatedAt: new Date().toISOString(),
    candidate: updatedCandidate,
  };
  await host.upsertModule(
    owner,
    WORKSPACE_PROTOCOL_URI,
    'review',
    reviewId,
    asData(next),
    `review-decision:${requestId}`,
    undefined,
    record,
  );
  return next;
}

export async function listReceipts(host: CaptureHost, owner: string): Promise<Array<CaptureReceipt & { id: string }>> {
  return (await host.listed(owner, WORKSPACE_PROTOCOL_URI, 'receipt'))
    .map(record => ({ ...(record.data as unknown as CaptureReceipt), id: record.id }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Resolves a single capture receipt by exact operationId (including receipts older than
 * the latest 30 shown in Inbox) along with a live comparison against the current DWN record.
 */
export async function getReceiptDetail(
  host: CaptureHost,
  owner: string,
  operationId: string,
): Promise<
  | {
      receipt: CaptureReceipt & { id: string };
      live: {
        existsNow: boolean;
        unavailable?: boolean;
        currentData?: Record<string, unknown>;
        currentDataCid?: string;
        changedSinceSave: boolean;
        canUndo: boolean;
        reason?: string;
      };
    }
  | undefined
> {
  if (!operationId || operationId.length > 240) return undefined;
  const rows = await host.records(owner, WORKSPACE_PROTOCOL_URI, 'receipt', undefined, { key: hash(operationId) });
  const record = rows[0];
  if (!record) return undefined;
  const receipt = { ...(record.data as unknown as CaptureReceipt), id: record.id };
  const isDelete = receipt.operation === 'delete' || (receipt.after === null && isRecord(receipt.before));
  let current: BackgroundDataRecord | undefined;
  let readError: unknown;
  try {
    current = await host.readRecordById(
      owner,
      receipt.module,
      receipt.path,
      receipt.recordId,
      undefined,
      receipt.parentContextId,
    );
  } catch (error) {
    readError = error;
    current = undefined;
  }
  if (receipt.undoneAt) {
    return {
      receipt,
      live: {
        existsNow: Boolean(current),
        ...(readError ? { unavailable: true } : {}),
        ...(current ? { currentData: current.data, currentDataCid: current.dataCid } : {}),
        changedSinceSave: false,
        canUndo: false,
        reason: 'This change has already been undone.',
      },
    };
  }
  if (readError) {
    const errCode =
      typeof (readError as { code?: unknown })?.code === 'string' ? (readError as { code: string }).code : '';
    const errStatus =
      typeof (readError as { status?: unknown })?.status === 'number' ? (readError as { status: number }).status : 0;
    const isPermissionError =
      errStatus === 401 ||
      errStatus === 403 ||
      ['BACKGROUND_PERMISSION_REQUIRED', 'NO_DELEGATED_SESSION', 'REVOKED'].includes(errCode);
    return {
      receipt,
      live: {
        existsNow: false,
        unavailable: true,
        changedSinceSave: false,
        canUndo: false,
        reason: isPermissionError
          ? 'Wallet access to this collection is needed to verify the current record before undoing.'
          : 'Unable to reach your DWN to verify the current record right now. Try again shortly.',
      },
    };
  }
  if (isDelete) {
    const existsNow = Boolean(current);
    return {
      receipt,
      live: {
        existsNow,
        ...(current ? { currentData: current.data, currentDataCid: current.dataCid } : {}),
        changedSinceSave: existsNow,
        canUndo: !existsNow,
        ...(existsNow ? { reason: 'A record with this ID already exists.' } : {}),
      },
    };
  }
  if (!current) {
    return {
      receipt,
      live: {
        existsNow: false,
        changedSinceSave: true,
        canUndo: false,
        reason: 'This record was already deleted after the save.',
      },
    };
  }
  const changedSinceSave = receipt.afterDataCid
    ? current.dataCid !== receipt.afterDataCid
    : canonicalJson(current.data) !== canonicalJson(receipt.after);
  return {
    receipt,
    live: {
      existsNow: true,
      currentData: current.data,
      currentDataCid: current.dataCid,
      changedSinceSave,
      canUndo: !changedSinceSave,
      ...(changedSinceSave
        ? { reason: 'This record was edited after the saved change. Automatic undo will not overwrite newer edits.' }
        : {}),
    },
  };
}

async function undoDeleteReceipt(
  host: CaptureHost,
  owner: string,
  receipt: CaptureReceipt,
  receiptRecord: BackgroundDataRecord,
  context: JobExecutionContext,
): Promise<JobOutcome> {
  const existing = (
    await host.options.data(
      owner,
      {
        operation: 'query',
        module: receipt.module,
        path: receipt.path,
        recordId: receipt.recordId,
        parentContextId: receipt.parentContextId,
      },
      context,
    )
  ).records?.[0];
  if (existing) throw new JobExecutionError('UNDO_RECORD_CHANGED', 'This record already exists in your DWN.', false);
  const operationId = `undo:${receipt.operationId}`;
  const result = await host.options.data(
    owner,
    {
      operation: 'commit',
      module: receipt.module,
      path: receipt.path,
      operationId,
      ...(receipt.parentContextId ? { parentContextId: receipt.parentContextId } : {}),
      data: receipt.before as Record<string, unknown>,
    },
    context,
  );
  if (!result.committed || !result.recordId)
    throw new JobExecutionError('UNDO_UNCONFIRMED', 'The DWN has not confirmed restoring this record.');
  await host.upsert(
    owner,
    'receipt',
    receipt.operationId,
    asData({ ...receipt, undoneAt: context.lease.job.createdAt }),
    `undo-receipt:${receipt.operationId}`,
    context,
    receiptRecord,
  );
  return { result: { status: 'undone', recordId: result.recordId } };
}

async function undoWriteReceipt(
  host: CaptureHost,
  owner: string,
  receipt: CaptureReceipt,
  receiptRecord: BackgroundDataRecord,
  context: JobExecutionContext,
): Promise<JobOutcome> {
  let checkpoint = context.lease.checkpoint as { expectedDataCid?: string } | undefined;
  if (!checkpoint?.expectedDataCid) {
    const current = (
      await host.options.data(
        owner,
        {
          operation: 'query',
          module: receipt.module,
          path: receipt.path,
          recordId: receipt.recordId,
          parentContextId: receipt.parentContextId,
        },
        context,
      )
    ).records?.[0];
    if (
      !current ||
      (receipt.afterDataCid
        ? current.dataCid !== receipt.afterDataCid
        : canonicalJson(current.data) !== canonicalJson(receipt.after))
    )
      throw new JobExecutionError(
        'UNDO_RECORD_CHANGED',
        'This record was edited after it was saved, so undo would overwrite that edit. Open it in Data to change it.',
        false,
      );
    checkpoint = { expectedDataCid: current.dataCid };
    context.checkpoint('undo_prepared', checkpoint);
  }
  const operationId = `undo:${receipt.operationId}`;
  if (isRecord(receipt.before)) {
    const result = await host.options.data(
      owner,
      {
        operation: 'commit',
        module: receipt.module,
        path: receipt.path,
        operationId,
        recordId: receipt.recordId,
        expectedDataCid: checkpoint.expectedDataCid,
        ...(receipt.parentContextId ? { parentContextId: receipt.parentContextId } : {}),
        data: receipt.before,
      },
      context,
    );
    if (!result.committed) throw new JobExecutionError('UNDO_UNCONFIRMED', 'The DWN has not confirmed this undo.');
  } else {
    const result = await host.options.data(
      owner,
      {
        operation: 'delete',
        module: receipt.module,
        path: receipt.path,
        operationId,
        recordId: receipt.recordId,
        expectedDataCid: checkpoint.expectedDataCid!,
      },
      context,
    );
    if (!result.deleted) throw new JobExecutionError('UNDO_UNCONFIRMED', 'The DWN has not confirmed this undo.');
  }
  await host.upsert(
    owner,
    'receipt',
    receipt.operationId,
    asData({ ...receipt, undoneAt: context.lease.job.createdAt }),
    `undo-receipt:${receipt.operationId}`,
    context,
    receiptRecord,
  );
  return { result: { status: 'undone', recordId: receipt.recordId } };
}

export async function undoCapture(host: CaptureHost, raw: unknown, context: JobExecutionContext): Promise<JobOutcome> {
  if (!isRecord(raw) || typeof raw.operationId !== 'string')
    throw new JobExecutionError('INVALID_UNDO', 'Choose a captured save to undo.', false);
  const owner = context.lease.ownerDid;
  const receiptRecord = (
    await host.records(owner, WORKSPACE_PROTOCOL_URI, 'receipt', context, { key: hash(raw.operationId) })
  )[0];
  if (!receiptRecord) throw new JobExecutionError('RECEIPT_NOT_FOUND', 'The captured save could not be found.', false);
  const receipt = receiptRecord.data as unknown as CaptureReceipt;
  if (receipt.undoneAt) return { result: { status: 'undone', recordId: receipt.recordId } };
  if (receipt.operation === 'delete' || (receipt.after === null && isRecord(receipt.before))) {
    return undoDeleteReceipt(host, owner, receipt, receiptRecord, context);
  }
  return undoWriteReceipt(host, owner, receipt, receiptRecord, context);
}
