import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import type { BackgroundDataRecord, BackgroundDataResult } from '@briand/shared/background-data';
import {
  FILES_PROTOCOL_URI,
  findFileReferenceFields,
  MAX_BACKGROUND_FILE_BYTES,
  schemaAllowsFileReference,
  type PortableFileRef,
} from '@briand/shared/files-protocol';
import { hasSensitiveFields, moduleFingerprintSource, type DirectoryModule } from '@briand/shared/module-directory';
import { isRecord } from '@briand/shared/record-schema';
import type {
  CaptureCandidate,
  CaptureFileLink,
  CapturePolicy,
  CaptureReview,
} from '@briand/shared/workspace-protocol';
import { JobExecutionError } from '../background-job-runner.js';
import { isExcerptSupported } from './parsing.js';
import { stageReviewProposal } from './reviews-receipts.js';
import { hash, type AccessLevel, type CandidateExecutionContext } from './types.js';

/** Auto-links source chat attachments into a native `files/v1` schema reference field when available. */
export function autoLinkSourceAttachments(candidate: CaptureCandidate, schema: unknown): CaptureCandidate {
  if (!candidate.sourceAttachments?.length || candidate.fileLinks?.length) return candidate;
  const refFields = findFileReferenceFields(schema);
  if (refFields.length === 0) return candidate;
  const target = refFields[0]!;
  const chosen = target.isArray ? candidate.sourceAttachments.slice(0, 4) : candidate.sourceAttachments.slice(0, 1);
  return {
    ...candidate,
    fileLinks: chosen.map(att => ({
      field: target.field,
      kind: 'attachment' as const,
      targetRecordId: att.recordId,
      ...(target.isArray ? { isArray: true } : {}),
      ...(att.filename ? { name: att.filename } : {}),
      ...(att.mimeType ? { mediaType: att.mimeType } : {}),
    })),
  };
}

/**
 * Item 10: When an MCP save requests owner-approved file attachments on named fields,
 * pause in waiting_review with approvalUrl BEFORE running file promotion or record commit.
 */
export async function checkFileRequestsGate(
  exec: CandidateExecutionContext,
  candidate: CaptureCandidate,
  reviewId: string,
  review: CaptureReview | undefined,
  reviewRecord: BackgroundDataRecord | undefined,
): Promise<boolean> {
  const pendingFileRequests = (candidate.fileRequests ?? []).filter(
    req => !(candidate.fileLinks ?? []).some(link => link.field === req.field),
  );
  if (pendingFileRequests.length === 0 || (review && review.status !== 'pending')) return false;
  const requestedNames = pendingFileRequests.map(r => r.label || r.field).join(', ');
  const requiredAccess: Record<string, AccessLevel> = {
    [candidate.module]: 'write',
    [FILES_PROTOCOL_URI]: 'read',
  };
  await stageReviewProposal(exec, {
    reviewId,
    reviewRecord,
    candidate,
    reason: `Attach the requested file (${requestedNames}) and confirm before saving.`,
    requiredAccess,
    operationId: `review-files:${candidate.id}:${exec.context.lease.generation}`,
    waitCode: 'CAPTURE_FILE_ATTACHMENT_REQUIRED',
    waitRequiredAccess: requiredAccess,
  });
  return true;
}

async function verifyAndBuildPortableFileRef(
  exec: CandidateExecutionContext,
  candidate: CaptureCandidate,
  link: CaptureFileLink,
): Promise<PortableFileRef> {
  let targetFileId = link.targetRecordId;
  let promotedRef: PortableFileRef | undefined;
  if (link.kind === 'attachment') {
    const promoted = await exec.host.options.data(
      exec.owner,
      {
        operation: 'promote-attachment-to-file',
        operationId: `file-promote:${candidate.id}:${link.field}:${link.targetRecordId}`.slice(0, 240),
        attachmentRecordId: link.targetRecordId,
        ...(link.name ? { name: link.name } : {}),
      },
      exec.context,
    );
    if (!promoted.fileRef) {
      throw new JobExecutionError(
        'FILE_PROMOTION_FAILED',
        'Could not promote the approved attachment into your Files collection.',
      );
    }
    promotedRef = promoted.fileRef;
    targetFileId = promoted.fileRef.recordId;
  }
  // Verify encrypted content and digest through `read-file` (within 16 MiB ceiling).
  const verified = await exec.host.options.data(
    exec.owner,
    {
      operation: 'read-file',
      recordId: targetFileId,
      maxBytes: MAX_BACKGROUND_FILE_BYTES,
    },
    exec.context,
  );
  if (!verified.file) {
    throw new JobExecutionError(
      'FILE_NOT_FOUND',
      'The selected file could not be verified in your Files collection.',
      false,
    );
  }
  if (verified.file.byteLength <= 0 || verified.file.byteLength > MAX_BACKGROUND_FILE_BYTES) {
    throw new JobExecutionError('FILE_TOO_LARGE', 'File exceeds the 16 MiB background binary size limit.', false);
  }
  if (link.sha256 && verified.file.sha256 && verified.file.sha256 !== link.sha256) {
    throw new JobExecutionError(
      'FILE_DIGEST_MISMATCH',
      'The selected file content no longer matches the approved digest.',
      false,
    );
  }
  if (
    link.mediaType &&
    verified.file.mediaType &&
    verified.file.mediaType.split(';')[0].trim().toLowerCase() !== link.mediaType.split(';')[0].trim().toLowerCase()
  ) {
    throw new JobExecutionError(
      'FILE_TYPE_MISMATCH',
      'The selected file media type no longer matches the approved selection.',
      false,
    );
  }
  return {
    recordId: promotedRef?.recordId ?? verified.file.recordId,
    contentRecordId: promotedRef?.contentRecordId ?? verified.file.contentRecordId ?? verified.file.recordId,
    moduleUri: FILES_PROTOCOL_URI,
    modulePath: 'file',
    contextId: promotedRef?.contextId ?? verified.file.recordId,
    name: promotedRef?.name ?? verified.file.name,
    mediaType: promotedRef?.mediaType ?? verified.file.mediaType,
    byteLength: verified.file.byteLength,
    sha256: promotedRef?.sha256 ?? verified.file.sha256 ?? link.sha256 ?? '',
  };
}

/**
 * Returns true when policy, sensitivity, ambiguity, confidence, excerpt provenance, or
 * explicit review flags require owner confirmation before committing or promoting files.
 */
function candidateWillRequireReview(
  exec: CandidateExecutionContext,
  item: DirectoryModule,
  candidate: CaptureCandidate,
  policy: CapturePolicy | undefined,
): boolean {
  const automatic =
    !exec.options.requireReview &&
    !candidate.requireReview &&
    ((exec.options.directRequest === true && (!policy || policy.mode === 'requested')) ||
      (policy?.mode === 'automatic' && policy.moduleFingerprint === hash(moduleFingerprintSource(item.bundle))));
  return Boolean(
    exec.options.requireReview ||
      candidate.requireReview ||
      candidate.uncertainFields?.length ||
      candidate.sourceAttachments?.length ||
      !automatic ||
      candidate.ambiguous ||
      candidate.confidence < 0.9 ||
      !isExcerptSupported(exec.input.text, candidate.evidence.excerpt) ||
      hasSensitiveFields(candidate.data, item.capture),
  );
}

/**
 * Plan 17: Resolves/promotes owner-approved file links with separate checkpointing BEFORE record commit.
 * Existing files are verified via `read-file`; attachments are promoted with deterministic operationIds
 * so worker replacement or retry never duplicates a file.
 * Gated on the full review policy so attachments are never promoted to `files/v1` before owner approval.
 */
export async function promoteFileLinks(
  exec: CandidateExecutionContext,
  item: DirectoryModule,
  policy: CapturePolicy | undefined,
  candidate: CaptureCandidate,
  schema: unknown,
  access: BackgroundDataResult,
  connectorName: string | undefined,
  review: CaptureReview | undefined,
  retainedFiles: PortableFileRef[],
): Promise<{ candidate: CaptureCandidate; waited: boolean }> {
  const canPromoteFileLinksNow =
    review?.status === 'approved' || (!review && !candidateWillRequireReview(exec, item, candidate, policy));
  if (!candidate.fileLinks?.length || !canPromoteFileLinksNow) return { candidate, waited: false };

  exec.checkpoint.promotedFiles ??= {};
  let missingFilePermission = false;
  for (const link of candidate.fileLinks) {
    const neededFilesAccess: 'read' | 'write' = link.kind === 'attachment' ? 'write' : 'read';
    if (!access.modules?.includes(FILES_PROTOCOL_URI)) {
      exec.addPermissionWait(FILES_PROTOCOL_URI, neededFilesAccess, connectorName);
      missingFilePermission = true;
    }
    if (link.kind === 'attachment' && !access.modules?.includes(BRIAND_PROTOCOL_URI)) {
      exec.addPermissionWait(BRIAND_PROTOCOL_URI, 'read', connectorName);
      missingFilePermission = true;
    }
  }
  if (missingFilePermission) return { candidate, waited: true };

  const updatedData: Record<string, unknown> = { ...candidate.data };
  for (const link of candidate.fileLinks) {
    const fieldCheck = schemaAllowsFileReference(schema, link.field);
    if (!fieldCheck.allowed) {
      throw new JobExecutionError(
        'INVALID_FILE_LINK_FIELD',
        `Field "${link.field}" does not accept a Files RecordReference.`,
        false,
      );
    }
    const linkKey = `${candidate.id}:${link.field}:${link.kind}:${link.targetRecordId}`;
    let portableRef = exec.checkpoint.promotedFiles[linkKey];
    if (!portableRef) {
      portableRef = await verifyAndBuildPortableFileRef(exec, candidate, link);
      exec.checkpoint.promotedFiles[linkKey] = portableRef;
      exec.context.checkpoint('files_linked', exec.checkpoint);
    }
    retainedFiles.push(portableRef);
    const recordRefValue: Record<string, unknown> = {
      recordId: portableRef.recordId,
      moduleUri: FILES_PROTOCOL_URI,
      modulePath: 'file',
      ...(portableRef.contextId ? { contextId: portableRef.contextId } : {}),
    };
    if (fieldCheck.isArray || link.isArray) {
      const prevArr = Array.isArray(updatedData[link.field]) ? [...(updatedData[link.field] as unknown[])] : [];
      if (!prevArr.some(item => isRecord(item) && item.recordId === portableRef.recordId)) {
        prevArr.push(recordRefValue);
      }
      updatedData[link.field] = prevArr;
    } else {
      updatedData[link.field] = recordRefValue;
    }
  }
  return { candidate: { ...candidate, data: updatedData }, waited: false };
}

export async function promoteKeepOriginalFiles(
  exec: CandidateExecutionContext,
  candidate: CaptureCandidate,
  review: CaptureReview | undefined,
  access: BackgroundDataResult,
  connectorName: string | undefined,
  retainedFiles: PortableFileRef[],
): Promise<boolean> {
  const hasPendingKeepFiles = Boolean(
    review?.status === 'approved' &&
      candidate.keepOriginalFiles === true &&
      candidate.sourceAttachments?.some(
        att =>
          !(candidate.fileLinks ?? []).some(link => link.kind === 'attachment' && link.targetRecordId === att.recordId),
      ),
  );
  if (!hasPendingKeepFiles) return false;

  exec.checkpoint.promotedFiles ??= {};
  let missingKeepPermission = false;
  if (!access.modules?.includes(FILES_PROTOCOL_URI)) {
    exec.addPermissionWait(FILES_PROTOCOL_URI, 'write', connectorName);
    missingKeepPermission = true;
  }
  if (!access.modules?.includes(BRIAND_PROTOCOL_URI)) {
    exec.addPermissionWait(BRIAND_PROTOCOL_URI, 'read', connectorName);
    missingKeepPermission = true;
  }
  if (missingKeepPermission) return true;

  const linkedAttachmentIds = new Set(
    (candidate.fileLinks ?? []).filter(l => l.kind === 'attachment').map(l => l.targetRecordId),
  );
  for (const att of candidate.sourceAttachments ?? []) {
    if (linkedAttachmentIds.has(att.recordId)) continue;
    const keepKey = `keep:${candidate.id}:${att.recordId}`;
    let portableRef = exec.checkpoint.promotedFiles[keepKey];
    if (!portableRef) {
      const promoted = await exec.host.options.data(
        exec.owner,
        {
          operation: 'promote-attachment-to-file',
          operationId: `file-keep:${candidate.id}:${att.recordId}`.slice(0, 240),
          attachmentRecordId: att.recordId,
          ...(att.filename ? { name: att.filename } : {}),
        },
        exec.context,
      );
      if (!promoted.fileRef) {
        throw new JobExecutionError(
          'FILE_PROMOTION_FAILED',
          'Could not save the original file into your Enbox Files collection.',
        );
      }
      portableRef = promoted.fileRef;
      exec.checkpoint.promotedFiles[keepKey] = portableRef;
      exec.context.checkpoint('files_linked', exec.checkpoint);
    }
    retainedFiles.push(portableRef);
  }
  return false;
}
