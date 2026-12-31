import { createHash } from 'node:crypto';
import { DwnInterface } from '@enbox/agent';
import { DwnResponseError, type Enbox } from '@enbox/api';
import {
  attachmentFilename,
  attachmentMimeType,
  isTextAttachment,
  MAX_ATTACHMENT_ANALYSIS_BYTES,
  MAX_ATTACHMENT_TEXT_CHARS,
  MAX_BACKGROUND_ATTACHMENT_BYTES,
  MAX_BACKGROUND_VIDEO_ATTACHMENT_BYTES,
  MAX_CODE_TEXT_ATTACHMENT_BYTES,
  sniffImageMimeType,
  sniffVideoMimeType,
  validateBackgroundTextAttachment,
} from '@briand/shared/attachments';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import {
  BriandPrivateProtocol,
  BRIAND_PRIVATE_PROTOCOL_URI,
  privateInternalWorkspaceBundle,
} from '@briand/shared/briand-private-protocol';
import { BriandProtocol, BRIAND_PROTOCOL_URI, attachmentCodec } from '@briand/shared/briand-protocol';
import {
  FILES_PROTOCOL_URI,
  isSafeInlineVideoMime,
  MAX_BACKGROUND_FILE_BYTES,
  MAX_PROMOTED_VIDEO_FILE_BYTES,
  type PortableFileRef,
} from '@briand/shared/files-protocol';
import { findModule } from '@briand/shared/module-directory';
import { canonicalJson, isRecord, type ProtocolBundle } from '@briand/shared/record-schema';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { executeOutboxWrite, writeBinaryRecord } from './outbox.js';
import { commitRecord } from './records.js';
import { BackgroundDwnError, digest, remoteError, type OutboxContext } from './types.js';

async function readAttachmentRecord(enbox: Enbox, recordId: string, usePrivate: boolean) {
  const query = { from: enbox.connectedDid, filter: { recordId } };
  return usePrivate
    ? enbox.using(BriandPrivateProtocol).records.read('attachment', query)
    : enbox.using(BriandProtocol).records.read('attachment', query);
}

export async function readAttachment(
  enbox: Enbox,
  op: Extract<BackgroundDataOperation, { operation: 'attachment' }>,
  allowedModules: readonly string[],
): Promise<BackgroundDataResult> {
  const hasStandard = allowedModules.includes(BRIAND_PROTOCOL_URI);
  const usePrivate = !hasStandard && allowedModules.includes(BRIAND_PRIVATE_PROTOCOL_URI);
  if (!hasStandard && !usePrivate) {
    throw new BackgroundDwnError(
      'Authorize attachment access for background analysis.',
      'BACKGROUND_PERMISSION_REQUIRED',
      403,
    );
  }
  let record;
  try {
    record = await readAttachmentRecord(enbox, op.recordId, usePrivate);
  } catch (error) {
    if (error instanceof DwnResponseError) throw remoteError(error.status.code);
    throw error;
  }
  if (!record) throw new BackgroundDwnError('Attachment not found.', 'ATTACHMENT_NOT_FOUND', 404);
  const file = await record.value();
  const base = { filename: file.filename ?? 'Attachment', mimeType: file.mimeType, size: file.blob.size };
  if (isTextAttachment(base.mimeType, base.filename)) {
    const rawMax =
      typeof op.rawTextMaxBytes === 'number' && Number.isFinite(op.rawTextMaxBytes) && op.rawTextMaxBytes > 0
        ? Math.min(Math.floor(op.rawTextMaxBytes), MAX_CODE_TEXT_ATTACHMENT_BYTES)
        : undefined;
    const limitBytes = rawMax ?? MAX_ATTACHMENT_TEXT_CHARS * 4;
    const bytes = await file.blob.slice(0, limitBytes).arrayBuffer();
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes, {
      stream: file.blob.size > bytes.byteLength,
    });
    const text = rawMax ? decoded : decoded.slice(0, MAX_ATTACHMENT_TEXT_CHARS);
    const truncated = rawMax
      ? file.blob.size > bytes.byteLength
      : file.blob.size > bytes.byteLength || decoded.length > MAX_ATTACHMENT_TEXT_CHARS;
    return {
      attachment: {
        ...base,
        text,
        coverage: truncated
          ? rawMax
            ? `Text prefix (${bytes.byteLength} of ${file.blob.size} bytes).`
            : 'Text prefix only.'
          : 'UTF-8 text extracted from the encrypted original.',
      },
    };
  }
  if (file.blob.size > MAX_ATTACHMENT_ANALYSIS_BYTES) {
    return {
      attachment: { ...base, coverage: 'Saved for download; automatic analysis supports originals up to 8 MiB.' },
    };
  }
  return { attachment: { ...base, data: Buffer.from(await file.blob.arrayBuffer()).toString('base64') } };
}

const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_UPLOAD_ID_LOOKUP_PAGES = 4;
const UPLOAD_ID_LOOKUP_PAGE_SIZE = 16;

function mapLookupReadError(error: unknown): BackgroundDwnError {
  if (error instanceof BackgroundDwnError) return error;
  if (error instanceof DwnResponseError) return remoteError(error.status.code);
  return new BackgroundDwnError(
    'Failed to read attachment record from DWN. Retry reconciliation before concluding absence.',
    'DWN_UNAVAILABLE',
    503,
  );
}

/**
 * Owner-scoped typed binary attachment lookup by deterministic `uploadId` tag.
 * Bypasses JSON-only `records.ts`, handles 0, 1, multiple identical (deterministic
 * oldest-then-id match), and multiple conflicting digests (fail-closed 409), and
 * throws a retryable error on any failed or incomplete DWN read (never inferring absence).
 */
export async function findAttachmentByUploadId(
  enbox: Enbox,
  op: Extract<BackgroundDataOperation, { operation: 'find-attachment-by-upload-id' }>,
  allowedModules: readonly string[],
): Promise<BackgroundDataResult> {
  const hasStandard = allowedModules.includes(BRIAND_PROTOCOL_URI);
  const usePrivate = !hasStandard && allowedModules.includes(BRIAND_PRIVATE_PROTOCOL_URI);
  if (!hasStandard && !usePrivate) {
    throw new BackgroundDwnError('Authorize attachment access in your wallet.', 'BACKGROUND_PERMISSION_REQUIRED', 403);
  }
  if (typeof op.uploadId !== 'string' || !UPLOAD_ID_RE.test(op.uploadId)) {
    throw new BackgroundDwnError('Provide a valid attachment uploadId.', 'INVALID_UPLOAD_ID', 400);
  }
  const queryParams = {
    from: enbox.connectedDid,
    filter: { tags: { uploadId: op.uploadId } },
    pagination: { limit: UPLOAD_ID_LOOKUP_PAGE_SIZE },
  };

  type MatchedAttachment = {
    recordId: string;
    dataCid?: string;
    dateCreated: string;
    filename: string;
    mimeType: string;
    size: number;
    sha256: string;
  };
  const candidates: MatchedAttachment[] = [];

  try {
    let page = usePrivate
      ? await enbox.using(BriandPrivateProtocol).records.query('attachment', queryParams)
      : await enbox.using(BriandProtocol).records.query('attachment', queryParams);
    let pageCount = 0;
    while (page) {
      pageCount += 1;
      for (const record of page.records) {
        if (record.deleted || record.rawMessage?.descriptor?.method !== 'Write') continue;
        if (record.tags?.uploadId !== op.uploadId) continue;
        // Fetch each matched record via explicit `RecordsRead` (binding a `RecordsRead` grant and
        // raising real `DwnResponseError` on 401/403 even when payload exceeds the inline query threshold).
        const fullRecord = await readAttachmentRecord(enbox, record.id, usePrivate);
        if (!fullRecord || fullRecord.deleted || fullRecord.rawMessage?.descriptor?.method !== 'Write') {
          throw new BackgroundDwnError(
            'Attachment record could not be read after query. Retry reconciliation before concluding absence.',
            'DWN_UNAVAILABLE',
            503,
          );
        }
        const decoded = await fullRecord.value();
        if (!decoded?.blob) {
          throw new BackgroundDwnError('Incomplete attachment payload returned by DWN.', 'DWN_UNAVAILABLE', 503);
        }
        const rawBytes = Buffer.from(await decoded.blob.arrayBuffer());
        if (rawBytes.byteLength === 0 || rawBytes.byteLength !== decoded.blob.size) {
          throw new BackgroundDwnError('Incomplete attachment bytes returned by DWN.', 'DWN_UNAVAILABLE', 503);
        }
        const sha256 = createHash('sha256').update(rawBytes).digest('hex');
        const resolvedDataCid = fullRecord.dataCid ?? record.dataCid;
        candidates.push({
          recordId: fullRecord.id,
          ...(resolvedDataCid ? { dataCid: resolvedDataCid } : {}),
          dateCreated: fullRecord.dateCreated ?? record.dateCreated ?? '',
          filename: attachmentFilename(decoded.filename || 'attachment'),
          mimeType: attachmentMimeType(decoded.mimeType || 'application/octet-stream'),
          size: rawBytes.byteLength,
          sha256,
        });
      }
      const nextPage = await page.next();
      if (!nextPage) break;
      if (pageCount >= MAX_UPLOAD_ID_LOOKUP_PAGES) {
        throw new BackgroundDwnError(
          'Too many attachment records matched the same uploadId.',
          'ATTACHMENT_UPLOAD_ID_CONFLICT',
          409,
        );
      }
      page = nextPage;
    }
  } catch (error) {
    throw mapLookupReadError(error);
  }

  if (candidates.length === 0) return {};

  const expectedSha256 = candidates[0].sha256;
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i].sha256 !== expectedSha256) {
      throw new BackgroundDwnError(
        'Multiple conflicting attachments exist for the same uploadId.',
        'ATTACHMENT_UPLOAD_ID_CONFLICT',
        409,
      );
    }
  }

  candidates.sort((a, b) => {
    const aTs = Date.parse(a.dateCreated);
    const bTs = Date.parse(b.dateCreated);
    const aTime = Number.isFinite(aTs) ? aTs : Number.POSITIVE_INFINITY;
    const bTime = Number.isFinite(bTs) ? bTs : Number.POSITIVE_INFINITY;
    if (aTime !== bTime) return aTime - bTime;
    if (a.dateCreated !== b.dateCreated) return a.dateCreated < b.dateCreated ? -1 : 1;
    return a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0;
  });

  const winner = candidates[0];
  return {
    recordId: winner.recordId,
    ...(winner.dataCid ? { dataCid: winner.dataCid } : {}),
    attachmentRef: {
      recordId: winner.recordId,
      ...(winner.dataCid ? { dataCid: winner.dataCid } : {}),
      filename: winner.filename,
      mimeType: winner.mimeType,
      size: winner.size,
      sha256: winner.sha256,
    },
  };
}

export async function handleWriteAttachment(
  ctx: OutboxContext,
  enbox: Enbox,
  op: Extract<BackgroundDataOperation, { operation: 'write-attachment' }>,
  assertActive: () => void,
  allowedModules: readonly string[],
): Promise<BackgroundDataResult> {
  const moduleUri = allowedModules.includes(BRIAND_PROTOCOL_URI)
    ? BRIAND_PROTOCOL_URI
    : allowedModules.includes(BRIAND_PRIVATE_PROTOCOL_URI)
      ? BRIAND_PRIVATE_PROTOCOL_URI
      : undefined;
  if (!moduleUri) {
    throw new BackgroundDwnError('Authorize attachment access in your wallet.', 'BACKGROUND_PERMISSION_REQUIRED', 403);
  }
  if (!op.operationId || op.operationId.length > 240 || typeof op.data !== 'string' || !op.data.length) {
    throw new BackgroundDwnError('Invalid attachment write operation.', 'INVALID_BACKGROUND_WRITE');
  }
  const bytes = Buffer.from(op.data, 'base64');
  if (!bytes.byteLength || bytes.byteLength > MAX_BACKGROUND_VIDEO_ATTACHMENT_BYTES) {
    throw new BackgroundDwnError('The attachment exceeds the background size limit.', 'INVALID_ATTACHMENT_DATA', 422);
  }
  const videoMime = sniffVideoMimeType(bytes);
  let detectedMime: string | undefined;
  if (videoMime) {
    detectedMime = videoMime;
  } else {
    if (bytes.byteLength > MAX_BACKGROUND_ATTACHMENT_BYTES) {
      throw new BackgroundDwnError('The attachment exceeds the background size limit.', 'INVALID_ATTACHMENT_DATA', 422);
    }
    detectedMime = sniffImageMimeType(bytes) ?? validateBackgroundTextAttachment(bytes, op.mimeType, op.filename);
  }
  if (!detectedMime) {
    throw new BackgroundDwnError(
      'Only valid PNG, JPEG, WebP, or GIF images, MP4 or WebM videos, or UTF-8 CSV, JSON, Markdown, ICS, or plain text files can be saved.',
      'INVALID_ATTACHMENT_DATA',
      422,
    );
  }
  const bundle =
    moduleUri === BRIAND_PRIVATE_PROTOCOL_URI
      ? privateInternalWorkspaceBundle(moduleUri)
      : internalWorkspaceBundle(moduleUri);
  if (!bundle) {
    throw new BackgroundDwnError(
      'Attachment workspace protocol definition is unavailable.',
      'BACKGROUND_MODULE_MISSING',
      409,
    );
  }
  return ctx.runSingleFlight(op.operationId, () =>
    writeAttachment(ctx, enbox, bundle, moduleUri, op, bytes, detectedMime, assertActive),
  );
}

async function writeAttachment(
  ctx: OutboxContext,
  enbox: Enbox,
  bundle: ProtocolBundle,
  moduleUri: string,
  op: Extract<BackgroundDataOperation, { operation: 'write-attachment' }>,
  bytes: Buffer,
  detectedMime: string,
  assertActive: () => void,
): Promise<BackgroundDataResult> {
  const { sourceJobId, ...semantic } = op;
  const filename = attachmentFilename(op.filename);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const committed = await executeOutboxWrite(ctx, {
    enbox,
    bundle,
    module: moduleUri,
    path: 'attachment',
    operationId: op.operationId,
    sourceJobId,
    hash: digest(canonicalJson(semantic)),
    recordConflictMessage: 'The attachment record already exists with different content.',
    encryptionErrorMessage: 'The delegate could not prepare an encrypted attachment write.',
    assertActive,
    prepare: async delegatedGrant => {
      const uploadId =
        typeof op.uploadId === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(op.uploadId)
          ? op.uploadId
          : `bg-${digest(op.operationId).slice(0, 32)}`;
      const encoded = await attachmentCodec.encode({
        filename,
        mimeType: detectedMime,
        blob: new Blob([new Uint8Array(bytes)], { type: detectedMime }),
      });
      assertActive();
      const draft = await enbox.agent.processDwnRequest({
        author: enbox.connectedDid,
        target: enbox.connectedDid,
        granteeDid: enbox.delegateDid,
        messageType: DwnInterface.RecordsWrite,
        store: false,
        messageParams: {
          module: moduleUri,
          modulePath: 'attachment',
          schema: bundle.definition.types.attachment?.schema,
          dataFormat: encoded.dataFormat,
          delegatedGrant,
          tags: { uploadId },
        },
        dataStream: encoded.data,
      });
      return { draft };
    },
  });
  return {
    committed: true,
    recordId: committed.recordId,
    dataCid: committed.dataCid,
    attachmentRef: {
      recordId: committed.recordId,
      dataCid: committed.dataCid,
      filename,
      mimeType: detectedMime,
      size: bytes.byteLength,
      sha256,
    },
  };
}

export async function handleWriteOrPromoteFile(
  ctx: OutboxContext,
  enbox: Enbox,
  op: Extract<BackgroundDataOperation, { operation: 'write-file' | 'promote-attachment-to-file' }>,
  assertActive: () => void,
  allowedModules: readonly string[],
): Promise<BackgroundDataResult> {
  if (!allowedModules.includes(FILES_PROTOCOL_URI)) {
    throw new BackgroundDwnError(
      'Authorize Files access in your wallet to store portable files.',
      'BACKGROUND_PERMISSION_REQUIRED',
      403,
    );
  }
  if (!op.operationId || op.operationId.length > 240) {
    throw new BackgroundDwnError('Invalid file write operation.', 'INVALID_BACKGROUND_WRITE');
  }
  const filesBundle = (await ctx.resolveBundle(FILES_PROTOCOL_URI, enbox)) ?? findModule(FILES_PROTOCOL_URI)?.bundle;
  if (!filesBundle || filesBundle.definition.module !== FILES_PROTOCOL_URI) {
    throw new BackgroundDwnError('Files module definition is unavailable.', 'BACKGROUND_MODULE_MISSING', 409);
  }
  let name: string;
  let mediaType: string;
  let bytes: Buffer;
  if (op.operation === 'promote-attachment-to-file') {
    const hasStandard = allowedModules.includes(BRIAND_PROTOCOL_URI);
    const usePrivate = !hasStandard && allowedModules.includes(BRIAND_PRIVATE_PROTOCOL_URI);
    if (!hasStandard && !usePrivate) {
      throw new BackgroundDwnError(
        'Authorize attachment access to copy this file.',
        'BACKGROUND_PERMISSION_REQUIRED',
        403,
      );
    }
    let record;
    try {
      record = await readAttachmentRecord(enbox, op.attachmentRecordId, usePrivate);
    } catch (error) {
      if (error instanceof DwnResponseError) {
        const mapped = remoteError(error.status.code);
        if ((mapped as { refused?: boolean }).refused) Object.assign(mapped, { unsent: true });
        throw mapped;
      }
      throw error;
    }
    if (!record) throw new BackgroundDwnError('Attachment not found.', 'ATTACHMENT_NOT_FOUND', 404);
    const att = await record.value();
    name = attachmentFilename(op.name || att.filename || 'file');
    mediaType =
      typeof att.mimeType === 'string' && att.mimeType.trim()
        ? att.mimeType.split(';')[0].trim()
        : 'application/octet-stream';
    bytes = Buffer.from(await att.blob.arrayBuffer());
  } else {
    if (typeof op.data !== 'string' || !op.data.length) {
      throw new BackgroundDwnError('Provide base64 file bytes.', 'INVALID_BACKGROUND_WRITE');
    }
    name = attachmentFilename(op.name);
    mediaType = typeof op.mediaType === 'string' ? op.mediaType.split(';')[0].trim() : '';
    bytes = Buffer.from(op.data, 'base64');
  }
  if (!/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(mediaType)) {
    throw new BackgroundDwnError('Invalid file media type.', 'INVALID_FILE_DATA', 422);
  }
  const normalizedMediaType = mediaType.split(';')[0].trim().toLowerCase();
  const isValidatedPromotedVideo =
    op.operation === 'promote-attachment-to-file' &&
    isSafeInlineVideoMime(normalizedMediaType) &&
    sniffVideoMimeType(bytes) === normalizedMediaType;
  const hardMaxFileBytes = isValidatedPromotedVideo ? MAX_PROMOTED_VIDEO_FILE_BYTES : MAX_BACKGROUND_FILE_BYTES;
  const maxFileBytes =
    op.operation === 'promote-attachment-to-file' &&
    typeof op.maxBytes === 'number' &&
    Number.isFinite(op.maxBytes) &&
    op.maxBytes > 0
      ? Math.min(Math.floor(op.maxBytes), hardMaxFileBytes)
      : hardMaxFileBytes;
  if (!bytes.byteLength || bytes.byteLength > maxFileBytes) {
    throw new BackgroundDwnError('File exceeds the background binary size limit.', 'INVALID_FILE_DATA', 422);
  }
  return ctx.runSingleFlight(`file:${op.operationId}`, () =>
    writePortableFile(
      ctx,
      enbox,
      filesBundle,
      {
        operationId: op.operationId,
        name,
        mediaType,
        bytes,
        description: op.description,
        sourceJobId: op.sourceJobId,
      },
      assertActive,
      allowedModules,
    ),
  );
}

async function writePortableFile(
  ctx: OutboxContext,
  enbox: Enbox,
  bundle: ProtocolBundle,
  input: {
    operationId: string;
    name: string;
    mediaType: string;
    bytes: Buffer;
    description?: string;
    sourceJobId?: string;
  },
  assertActive: () => void,
  allowedModules: readonly string[],
): Promise<BackgroundDataResult> {
  const sha256 = createHash('sha256').update(input.bytes).digest('hex');
  const description =
    typeof input.description === 'string' && input.description.trim()
      ? input.description.trim().slice(0, 1000)
      : undefined;
  const baseFileData: Record<string, unknown> = {
    name: input.name,
    mediaType: input.mediaType,
    byteLength: input.bytes.byteLength,
    sha256,
    ...(description ? { description } : {}),
  };
  // 1. Create the encrypted `file` metadata record.
  const createdFile = await commitRecord(
    ctx,
    enbox,
    bundle,
    {
      operation: 'commit',
      module: FILES_PROTOCOL_URI,
      path: 'file',
      operationId: `${input.operationId}:file`,
      data: baseFileData,
      ...(input.sourceJobId ? { sourceJobId: input.sourceJobId } : {}),
    },
    assertActive,
    allowedModules,
  );
  const fileRecordId = createdFile.recordId!;
  const fileDataCid = createdFile.dataCid!;
  // 2. Write the immutable encrypted `file/content` binary bytes underneath `file`.
  const writtenContent = await writeBinaryRecord(
    ctx,
    enbox,
    bundle,
    {
      module: FILES_PROTOCOL_URI,
      path: 'file/content',
      operationId: `${input.operationId}:content`,
      parentContextId: fileRecordId,
      bytes: input.bytes,
      dataFormat: 'application/octet-stream',
      ...(input.sourceJobId ? { sourceJobId: input.sourceJobId } : {}),
    },
    assertActive,
  );
  // 3. Link `currentContent` on the `file` metadata record.
  const linked = await commitRecord(
    ctx,
    enbox,
    bundle,
    {
      operation: 'commit',
      module: FILES_PROTOCOL_URI,
      path: 'file',
      operationId: `${input.operationId}:link`,
      recordId: fileRecordId,
      expectedDataCid: fileDataCid,
      data: {
        ...baseFileData,
        currentContent: {
          recordId: writtenContent.recordId,
          moduleUri: FILES_PROTOCOL_URI,
          modulePath: 'file/content',
          contextId: `${fileRecordId}/${writtenContent.recordId}`,
        },
      },
      ...(input.sourceJobId ? { sourceJobId: input.sourceJobId } : {}),
    },
    assertActive,
    allowedModules,
  );
  const fileRef: PortableFileRef = {
    recordId: fileRecordId,
    contentRecordId: writtenContent.recordId,
    moduleUri: FILES_PROTOCOL_URI,
    modulePath: 'file',
    contextId: fileRecordId,
    name: input.name,
    mediaType: input.mediaType,
    byteLength: input.bytes.byteLength,
    sha256,
  };
  return { committed: true, recordId: fileRecordId, dataCid: linked.dataCid, fileRef };
}

export async function readPortableFile(
  enbox: Enbox,
  op: Extract<BackgroundDataOperation, { operation: 'read-file' }>,
  allowedModules: readonly string[],
): Promise<BackgroundDataResult> {
  if (!allowedModules.includes(FILES_PROTOCOL_URI)) {
    throw new BackgroundDwnError('Authorize Files access to read stored files.', 'BACKGROUND_PERMISSION_REQUIRED', 403);
  }
  if (!op.recordId || op.recordId.length > 256) {
    throw new BackgroundDwnError('Provide a file recordId.', 'INVALID_RECORD_ID', 400);
  }
  const fileRead = await enbox.dwn.records.read({
    from: enbox.connectedDid,
    filter: { recordId: op.recordId, module: FILES_PROTOCOL_URI, modulePath: 'file' },
  });
  if (fileRead.status.code === 404) {
    throw new BackgroundDwnError('File not found.', 'FILE_NOT_FOUND', 404);
  }
  if (fileRead.status.code !== 200) throw remoteError(fileRead.status.code);
  if (!fileRead.record) {
    throw new BackgroundDwnError('File not found.', 'FILE_NOT_FOUND', 404);
  }
  const meta = await fileRead.record.data.json();
  if (!isRecord(meta) || typeof meta.name !== 'string' || typeof meta.mediaType !== 'string') {
    throw new BackgroundDwnError('Stored file metadata is invalid.', 'INVALID_RECORD_DATA', 422);
  }
  const normalizedMetaType = meta.mediaType.split(';')[0].trim().toLowerCase();
  const metaIsVideo = isSafeInlineVideoMime(normalizedMetaType);
  const hardCap = metaIsVideo ? MAX_PROMOTED_VIDEO_FILE_BYTES : MAX_BACKGROUND_FILE_BYTES;
  const maxBytes =
    typeof op.maxBytes === 'number' && Number.isFinite(op.maxBytes) && op.maxBytes > 0
      ? Math.min(Math.floor(op.maxBytes), hardCap)
      : hardCap;
  let contentRecordId =
    isRecord(meta.currentContent) && typeof meta.currentContent.recordId === 'string'
      ? meta.currentContent.recordId
      : undefined;
  if (!contentRecordId) {
    const children = await enbox.dwn.records.query({
      from: enbox.connectedDid,
      filter: {
        module: FILES_PROTOCOL_URI,
        modulePath: 'file/content',
        contextId: fileRead.record.contextId ?? op.recordId,
      },
      pagination: { limit: 1 },
    });
    if (children.status.code !== 200) throw remoteError(children.status.code);
    contentRecordId = children.records?.[0]?.id;
  }
  let dataBase64: string | undefined;
  let byteLength = typeof meta.byteLength === 'number' ? meta.byteLength : 0;
  if (contentRecordId) {
    const contentRead = await enbox.dwn.records.read({
      from: enbox.connectedDid,
      filter: { recordId: contentRecordId, module: FILES_PROTOCOL_URI, modulePath: 'file/content' },
    });
    if (contentRead.status.code === 404) {
      throw new BackgroundDwnError('File content not found.', 'FILE_NOT_FOUND', 404);
    }
    if (contentRead.status.code !== 200 || !contentRead.record) {
      throw remoteError(contentRead.status.code === 200 ? 503 : contentRead.status.code);
    }
    const blob = await contentRead.record.data.blob();
    byteLength = blob.size;
    if (blob.size <= maxBytes) {
      const rawBytes = new Uint8Array(await blob.arrayBuffer());
      if (rawBytes.byteLength <= MAX_BACKGROUND_FILE_BYTES || sniffVideoMimeType(rawBytes) === normalizedMetaType) {
        dataBase64 = Buffer.from(rawBytes).toString('base64');
      }
    }
  }
  return {
    file: {
      recordId: op.recordId,
      ...(contentRecordId ? { contentRecordId } : {}),
      name: meta.name,
      mediaType: meta.mediaType,
      byteLength,
      ...(typeof meta.sha256 === 'string' ? { sha256: meta.sha256 } : {}),
      ...(dataBase64 !== undefined ? { data: dataBase64 } : {}),
    },
  };
}
