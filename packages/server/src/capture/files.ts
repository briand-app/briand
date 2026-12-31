import { createHash } from 'node:crypto';
import type { BackgroundDataRecord, BackgroundDataResult } from '@briand/shared/background-data';
import {
  FILES_PROTOCOL_URI,
  findFileReferenceFields,
  MAX_BACKGROUND_FILE_BYTES,
  schemaAllowsFileReference,
  type PortableFileRef,
} from '@briand/shared/files-protocol';
import type { DirectoryModule } from '@briand/shared/module-directory';
import { isRecord } from '@briand/shared/record-schema';
import type { CaptureCandidate, CapturePolicy, CaptureReview } from '@briand/shared/workspace-protocol';
import { JobExecutionError, type JobExecutionContext } from '../background-job-runner.js';
import { evaluateCandidateReviewPolicy, requiredFileAccess } from './policy-helpers.js';
import { stageReviewProposal } from './reviews-receipts.js';
import type { AccessLevel, BackgroundDataExecutor, CandidateExecutionContext } from './types.js';

/** Auto-links source chat attachments into a native `files/v1` schema reference field when available. */
export function autoLinkSourceAttachments(candidate: CaptureCandidate, schema: unknown): CaptureCandidate {
  if (!candidate.sourceAttachments?.length || candidate.fileLinks?.length) return candidate;
  const target = findFileReferenceFields(schema)[0];
  if (!target) return candidate;
  return {
    ...candidate,
    fileLinks: candidate.sourceAttachments.slice(0, target.isArray ? 4 : 1).map(att => ({
      field: target.field,
      kind: 'attachment' as const,
      targetRecordId: att.recordId,
      ...(target.isArray ? { isArray: true } : {}),
      ...(att.filename ? { name: att.filename } : {}),
      ...(att.mimeType ? { mediaType: att.mimeType } : {}),
    })),
  };
}

/** Pauses MCP saves requesting owner-approved file attachments BEFORE promotion or record commit. */
export async function checkFileRequestsGate(
  exec: CandidateExecutionContext,
  candidate: CaptureCandidate,
  reviewId: string,
  review: CaptureReview | undefined,
  reviewRecord: BackgroundDataRecord | undefined,
): Promise<boolean> {
  const pending = (candidate.fileRequests ?? []).filter(
    req => !(candidate.fileLinks ?? []).some(link => link.field === req.field),
  );
  if (!pending.length || (review && review.status !== 'pending')) return false;
  const requiredAccess: Record<string, AccessLevel> = { [candidate.module]: 'write', [FILES_PROTOCOL_URI]: 'read' };
  await stageReviewProposal(exec, {
    reviewId,
    reviewRecord,
    candidate,
    reason: `Attach the requested file (${pending.map(r => r.label || r.field).join(', ')}) and confirm before saving.`,
    requiredAccess,
    operationId: `review-files:${candidate.id}:${exec.context.lease.generation}`,
    waitCode: 'CAPTURE_FILE_ATTACHMENT_REQUIRED',
    waitRequiredAccess: requiredAccess,
  });
  return true;
}

async function promoteAttachmentToFile(
  data: BackgroundDataExecutor,
  owner: string,
  operationId: string,
  attachmentRecordId: string,
  name: string | undefined,
  context?: JobExecutionContext,
): Promise<PortableFileRef> {
  let promoted: BackgroundDataResult;
  try {
    promoted = await data(
      owner,
      {
        operation: 'promote-attachment-to-file',
        operationId: operationId.slice(0, 240),
        attachmentRecordId,
        maxBytes: MAX_BACKGROUND_FILE_BYTES,
        ...(name ? { name } : {}),
      },
      context,
    );
  } catch (error) {
    if (
      error instanceof Error &&
      (error as { code?: unknown }).code === 'INVALID_FILE_DATA' &&
      /size limit/i.test(error.message)
    ) {
      throw new JobExecutionError('FILE_TOO_LARGE', 'File exceeds the 16 MiB background binary size limit.', false);
    }
    throw error;
  }
  if (!promoted.fileRef) {
    throw new JobExecutionError(
      'FILE_PROMOTION_FAILED',
      'Could not promote the approved attachment into your Files collection.',
    );
  }
  return promoted.fileRef;
}

/** Verifies an owner file or chat attachment (16 MiB cap, optional digest/mediaType), promoting attachments when requested. */
export async function verifyAndPromoteFileRef(
  data: BackgroundDataExecutor,
  owner: string,
  spec: {
    kind: 'file' | 'attachment';
    recordId: string;
    promote?: boolean;
    operationId?: string;
    name?: string;
    sha256?: string;
    mediaType?: string;
  },
  context?: JobExecutionContext,
): Promise<PortableFileRef> {
  if (spec.kind === 'attachment' && !spec.promote) {
    const read = await data(owner, { operation: 'attachment', recordId: spec.recordId }, context);
    if (!read.attachment?.data)
      throw new JobExecutionError('FILE_NOT_FOUND', 'Selected attachment was not found.', false);
    const buf = Buffer.from(read.attachment.data, 'base64');
    if (buf.byteLength <= 0 || buf.byteLength > MAX_BACKGROUND_FILE_BYTES) {
      throw new JobExecutionError('FILE_TOO_LARGE', 'Selected attachment exceeds the 16 MiB limit.', false);
    }
    return {
      recordId: spec.recordId,
      contentRecordId: spec.recordId,
      moduleUri: FILES_PROTOCOL_URI,
      modulePath: 'file',
      contextId: spec.recordId,
      name: read.attachment.filename ?? '',
      mediaType: read.attachment.mimeType ?? '',
      byteLength: buf.byteLength,
      sha256: createHash('sha256').update(buf).digest('hex'),
    };
  }
  const promotedRef =
    spec.kind === 'attachment'
      ? await promoteAttachmentToFile(
          data,
          owner,
          spec.operationId ?? `file-promote:${spec.recordId}`,
          spec.recordId,
          spec.name,
          context,
        )
      : undefined;
  const { file } = await data(
    owner,
    { operation: 'read-file', recordId: promotedRef?.recordId ?? spec.recordId, maxBytes: MAX_BACKGROUND_FILE_BYTES },
    context,
  );
  if (!file)
    throw new JobExecutionError(
      'FILE_NOT_FOUND',
      'The selected file could not be verified in your Files collection.',
      false,
    );
  if (file.byteLength <= 0 || file.byteLength > MAX_BACKGROUND_FILE_BYTES) {
    throw new JobExecutionError('FILE_TOO_LARGE', 'File exceeds the 16 MiB background binary size limit.', false);
  }
  if (spec.sha256 && file.sha256 && file.sha256 !== spec.sha256) {
    throw new JobExecutionError(
      'FILE_DIGEST_MISMATCH',
      'The selected file content no longer matches the approved digest.',
      false,
    );
  }
  if (
    spec.mediaType &&
    file.mediaType &&
    file.mediaType.split(';')[0].trim().toLowerCase() !== spec.mediaType.split(';')[0].trim().toLowerCase()
  ) {
    throw new JobExecutionError(
      'FILE_TYPE_MISMATCH',
      'The selected file media type no longer matches the approved selection.',
      false,
    );
  }
  return {
    recordId: promotedRef?.recordId ?? file.recordId,
    contentRecordId: promotedRef?.contentRecordId ?? file.contentRecordId ?? file.recordId,
    moduleUri: FILES_PROTOCOL_URI,
    modulePath: 'file',
    contextId: promotedRef?.contextId ?? file.recordId,
    name: promotedRef?.name ?? file.name,
    mediaType: promotedRef?.mediaType ?? file.mediaType,
    byteLength: file.byteLength,
    sha256: promotedRef?.sha256 ?? file.sha256 ?? spec.sha256 ?? '',
  };
}

function waitMissingFilePermissions(
  exec: CandidateExecutionContext,
  missing: Record<string, AccessLevel>,
  connectorName: string | undefined,
): boolean {
  const entries = Object.entries(missing);
  for (const [mod, level] of entries) exec.addPermissionWait(mod, level, connectorName);
  return entries.length > 0;
}

async function resolveCheckpointedFile(
  exec: CandidateExecutionContext,
  cacheKey: string,
  retainedFiles: PortableFileRef[],
  produce: () => Promise<PortableFileRef>,
): Promise<PortableFileRef> {
  const cache = (exec.checkpoint.promotedFiles ??= {});
  let ref = cache[cacheKey];
  if (!ref) {
    ref = await produce();
    cache[cacheKey] = ref;
    exec.context.checkpoint('files_linked', exec.checkpoint);
  }
  retainedFiles.push(ref);
  return ref;
}

/** Resolves/promotes owner-approved file links with separate checkpointing BEFORE record commit. */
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
  const canPromote =
    review?.status === 'approved' ||
    (!review &&
      !evaluateCandidateReviewPolicy({ exec, item, candidate, policy, includeSourceAttachments: true }).needsReview);
  if (!candidate.fileLinks?.length || !canPromote) return { candidate, waited: false };
  if (waitMissingFilePermissions(exec, requiredFileAccess(candidate.fileLinks, access.modules), connectorName)) {
    return { candidate, waited: true };
  }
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
    const ref = await resolveCheckpointedFile(
      exec,
      `${candidate.id}:${link.field}:${link.kind}:${link.targetRecordId}`,
      retainedFiles,
      () =>
        verifyAndPromoteFileRef(
          exec.host.options.data,
          exec.owner,
          {
            kind: link.kind,
            recordId: link.targetRecordId,
            promote: true,
            operationId: `file-promote:${candidate.id}:${link.field}:${link.targetRecordId}`,
            name: link.name,
            sha256: link.sha256,
            mediaType: link.mediaType,
          },
          exec.context,
        ),
    );
    const refVal: Record<string, unknown> = {
      recordId: ref.recordId,
      moduleUri: FILES_PROTOCOL_URI,
      modulePath: 'file',
      ...(ref.contextId ? { contextId: ref.contextId } : {}),
    };
    if (fieldCheck.isArray || link.isArray) {
      const prev = Array.isArray(updatedData[link.field]) ? [...(updatedData[link.field] as unknown[])] : [];
      if (!prev.some(entry => isRecord(entry) && entry.recordId === ref.recordId)) prev.push(refVal);
      updatedData[link.field] = prev;
    } else {
      updatedData[link.field] = refVal;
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
  const linkedIds = new Set(
    (candidate.fileLinks ?? []).filter(l => l.kind === 'attachment').map(l => l.targetRecordId),
  );
  const unlinked = (candidate.sourceAttachments ?? []).filter(att => !linkedIds.has(att.recordId));
  if (!(review?.status === 'approved' && candidate.keepOriginalFiles === true && unlinked.length)) return false;
  if (
    waitMissingFilePermissions(
      exec,
      requiredFileAccess(undefined, access.modules, { keepOriginalFiles: true }),
      connectorName,
    )
  ) {
    return true;
  }
  for (const att of unlinked) {
    await resolveCheckpointedFile(exec, `keep:${candidate.id}:${att.recordId}`, retainedFiles, () =>
      promoteAttachmentToFile(
        exec.host.options.data,
        exec.owner,
        `file-keep:${candidate.id}:${att.recordId}`,
        att.recordId,
        att.filename,
        exec.context,
      ),
    );
  }
  return false;
}
