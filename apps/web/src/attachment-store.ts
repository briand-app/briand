import type { FileEnvelopeData } from '@enbox/api';
import { getActiveBriandProtocol } from './confidential/vault';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { isRecord } from '@briand/shared/record-schema';
import {
  attachmentFilename,
  attachmentMimeType,
  isTextAttachment,
  MAX_ATTACHMENT_BYTES,
  sniffVideoMimeType,
  validAttachmentId,
  type AttachmentRef,
} from '@briand/shared/attachments';
import { browserData, BrowserDataClient, BrowserDataError } from './enbox';
import { withBrowserLock } from './browser-lock';

/** A file picked in the composer; `ref` is set once it is stored in the DWN. */
export interface PendingAttachment {
  uploadId: string;
  file: File;
  ref?: AttachmentRef;
}

export interface AttachmentProgress {
  stage: 'saving' | 'saved';
  loaded?: number;
  total?: number;
}
interface UploadReceipt {
  recordId?: string;
  sha256: string;
  size: number;
  filename: string;
  mimeType: string;
  state: 'saving' | 'saved' | 'deleted';
}
const uploadKey = (id: string) => 'attachment-upload:' + id;
const validUploadId = (value: string) => /^[A-Za-z0-9_-]{16,128}$/.test(value);
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
async function digest(blob: Blob) {
  return hex(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
}

export function normalizePortableFileSha256(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Verifies that a returned `file/content` child record belongs to the selected `file` metadata record:
 * - `id` matches `expected.contentRecordId` (when specified)
 * - `parentId` (direct or in `rawMessage.descriptor`) matches `expected.fileRecordId`
 * - `contextId` (when expected or present on the child) matches `expected.contextId` (or `fileRecordId`) directly
 *   or as `${expectedContextId}/${contentRecord.id}`
 * - optional `module` / `modulePath` (when present) match `files/v1` `file/content`
 */
export function matchesPortableFileContentIdentity(
  contentRecord: unknown,
  expected: {
    fileRecordId: string;
    contextId?: string;
    contentRecordId?: string;
  },
): boolean {
  if (!isRecord(contentRecord)) return false;
  const contentId =
    typeof contentRecord.id === 'string' && contentRecord.id.trim() ? contentRecord.id.trim() : undefined;
  if (expected.contentRecordId && contentId !== expected.contentRecordId) return false;

  const rawMessage = isRecord(contentRecord.rawMessage) ? contentRecord.rawMessage : undefined;
  const rawDescriptor = rawMessage && isRecord(rawMessage.descriptor) ? rawMessage.descriptor : undefined;

  const directModule =
    typeof contentRecord.module === 'string' && contentRecord.module.trim() ? contentRecord.module.trim() : undefined;
  const rawModule =
    rawDescriptor && typeof rawDescriptor.module === 'string' && rawDescriptor.module.trim()
      ? rawDescriptor.module.trim()
      : undefined;
  if ((directModule && directModule !== FILES_PROTOCOL_URI) || (rawModule && rawModule !== FILES_PROTOCOL_URI)) {
    return false;
  }

  const directModulePath =
    typeof contentRecord.modulePath === 'string' && contentRecord.modulePath.trim()
      ? contentRecord.modulePath.trim()
      : undefined;
  const rawModulePath =
    rawDescriptor && typeof rawDescriptor.modulePath === 'string' && rawDescriptor.modulePath.trim()
      ? rawDescriptor.modulePath.trim()
      : undefined;
  if (
    (directModulePath && directModulePath !== 'file/content') ||
    (rawModulePath && rawModulePath !== 'file/content')
  ) {
    return false;
  }

  const directParentId =
    typeof contentRecord.parentId === 'string' && contentRecord.parentId.trim()
      ? contentRecord.parentId.trim()
      : undefined;
  const rawParentId =
    rawDescriptor && typeof rawDescriptor.parentId === 'string' && rawDescriptor.parentId.trim()
      ? rawDescriptor.parentId.trim()
      : undefined;
  if (directParentId && rawParentId && directParentId !== rawParentId) return false;
  const parentId = directParentId ?? rawParentId;
  if (!parentId || parentId !== expected.fileRecordId) return false;

  const directContextId =
    typeof contentRecord.contextId === 'string' && contentRecord.contextId.trim()
      ? contentRecord.contextId.trim()
      : undefined;
  const rawContextId =
    rawMessage && typeof rawMessage.contextId === 'string' && rawMessage.contextId.trim()
      ? rawMessage.contextId.trim()
      : undefined;
  if (directContextId && rawContextId && directContextId !== rawContextId) return false;
  const childContextId = directContextId ?? rawContextId;

  const expectedContextId = expected.contextId?.trim() || undefined;
  if (expectedContextId) {
    if (!childContextId) return false;
    const matchesDirect = childContextId === expectedContextId;
    const matchesChild = contentId !== undefined && childContextId === `${expectedContextId}/${contentId}`;
    if (!matchesDirect && !matchesChild) return false;
  } else if (childContextId) {
    const matchesDirect = childContextId === expected.fileRecordId;
    const matchesChild = contentId !== undefined && childContextId === `${expected.fileRecordId}/${contentId}`;
    if (!matchesDirect && !matchesChild) return false;
  }

  return true;
}
/** Inspect signatures before treating a claimed MIME type as inline media.
 * This is a render/type boundary, not malware scanning or a document parser. */
export async function inspectAttachmentMimeType(blob: Blob, filename = ''): Promise<string> {
  const bytes = new Uint8Array(await blob.slice(0, 4096).arrayBuffer());
  const starts = (values: number[]) => values.every((value, index) => bytes[index] === value);
  if (starts([137, 80, 78, 71, 13, 10, 26, 10])) return 'image/png';
  if (starts([255, 216, 255])) return 'image/jpeg';
  const ascii = new TextDecoder('latin1').decode(bytes);
  if (ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a')) return 'image/gif';
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') return 'image/webp';
  if (ascii.startsWith('%PDF-')) return 'application/pdf';
  const sniffedVideo = sniffVideoMimeType(bytes);
  if (sniffedVideo) return sniffedVideo;
  if (ascii.slice(4, 8) === 'ftyp' && bytes.length >= 16) {
    const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false);
    const legacyVideoBrands = new Set(['M4VH', 'MSNV']);
    if (size >= 16 && size <= bytes.length) {
      for (let offset = 8; offset < size; offset += 4) {
        if (offset !== 12 && legacyVideoBrands.has(ascii.slice(offset, offset + 4))) return 'video/mp4';
      }
    }
  }
  if (starts([0x1a, 0x45, 0xdf, 0xa3]) && ascii.includes('webm')) return 'video/webm';
  const claimed = attachmentMimeType(blob.type);
  if (claimed.startsWith('image/') || claimed.startsWith('video/') || claimed === 'application/pdf')
    return 'application/octet-stream';
  if (isTextAttachment(claimed, filename)) {
    if (bytes.includes(0)) return 'application/octet-stream';
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
      return claimed === 'application/octet-stream' ? 'text/plain' : claimed;
    } catch {
      return 'application/octet-stream';
    }
  }
  return claimed;
}

/** Browser-owned immutable files. The inference server never receives this
 * service, an Enbox facade, a DWN endpoint, or permission to retrieve a file. */
export class BrowserAttachmentStore {
  constructor(private readonly data: BrowserDataClient = browserData) {}
  authorized(owner: string) {
    return this.data.attachmentsAuthorized(owner);
  }
  async ensureAccess(owner: string): Promise<void> {
    await this.data.initialize();
    if (this.data.getSnapshot().did !== owner)
      throw new BrowserDataError('The connected wallet changed. Re-select the files for the current wallet.', 409);
    if (await this.authorized(owner)) return;
    const current = this.data.getSnapshot();
    // Do not rotate a working delegate away from its unpublished local writes.
    // An expired grant must be renewed first so those writes can synchronize.
    if (['active', 'expiring-soon'].includes(current.connection ?? '')) {
      const pending = await this.data.flushPending(owner);
      if (pending.remaining)
        throw new BrowserDataError('Sync the changes saved on this device before enabling attachment access.', 409);
    }
    await this.data.connect([], false, 'delete');
    await this.data.localAccess(owner);
    if (!(await this.authorized(owner)))
      throw new BrowserDataError(
        'Approve this browser’s attachment read, write, and delete permissions in Enbox Wallet.',
        403,
      );
  }
  private async access(owner: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const api = await this.data.localAccess(owner);
    if (!(await this.authorized(owner)))
      throw new BrowserDataError('Enable attachment access in this browser before using files.', 403);
    await this.data.localAccess(owner);
    signal?.throwIfAborted();
    return api;
  }
  private async fence(owner: string, signal?: AbortSignal) {
    await this.data.localAccess(owner);
    signal?.throwIfAborted();
  }
  private locked<T>(owner: string, key: string, operation: () => Promise<T>): Promise<T> {
    return withBrowserLock('enbox-attachment:' + owner + ':' + key, operation);
  }
  async saveDraft(
    owner: string,
    uploadId: string,
    file: File,
    options: { signal?: AbortSignal; onProgress?: (progress: AttachmentProgress) => void } = {},
  ): Promise<AttachmentRef> {
    if (!validUploadId(uploadId)) throw new BrowserDataError('The upload needs a stable browser-generated identifier.');
    if (!(file instanceof Blob) || file.size > MAX_ATTACHMENT_BYTES)
      throw new BrowserDataError('Each attachment must be at most 25 MiB.');
    return this.locked(owner, uploadId, async () => {
      const api = await this.access(owner, options.signal);
      const filename = attachmentFilename(file.name);
      options.onProgress?.({ stage: 'saving', loaded: 0, total: file.size });
      const mimeType = await inspectAttachmentMimeType(file, filename);
      await this.fence(owner, options.signal);
      const sha256 = await digest(file);
      await this.fence(owner, options.signal);
      const previous = await this.data.readLocalState<UploadReceipt>(owner, uploadKey(uploadId));
      await this.fence(owner, options.signal);
      if (
        previous &&
        (previous.sha256 !== sha256 ||
          previous.size !== file.size ||
          previous.filename !== filename ||
          previous.mimeType !== mimeType)
      )
        throw new BrowserDataError('This upload identifier already belongs to another file. Re-select the file.', 409);
      if (previous?.state === 'deleted')
        throw new BrowserDataError('This attachment was removed. Re-select it to attach a new copy.', 409);
      const receipt: UploadReceipt = {
        sha256,
        size: file.size,
        filename,
        mimeType,
        state: 'saving',
        ...(previous?.recordId ? { recordId: previous.recordId } : {}),
      };
      if (!previous) await this.data.writeLocalState(owner, uploadKey(uploadId), receipt);
      await this.fence(owner, options.signal);
      const typed = api.using(getActiveBriandProtocol());
      let existing = previous?.recordId ? await typed.records.read('attachment', previous.recordId) : undefined;
      await this.fence(owner, options.signal);
      if (!existing) {
        const page = await typed.records.query('attachment', {
          filter: { tags: { uploadId } },
          pagination: { limit: 2 },
        });
        await this.fence(owner, options.signal);
        if (page.records.length > 1)
          throw new BrowserDataError(
            'This upload has conflicting local records. Its files were retained for recovery.',
            409,
          );
        existing = page.records[0];
      }
      if (!existing && previous?.recordId) {
        await this.data.access(owner);
        existing = await typed.records.read('attachment', { from: owner, filter: { recordId: previous.recordId } });
        await this.fence(owner, options.signal);
        if (!existing)
          throw new BrowserDataError(
            'The previous attachment is unavailable. Re-select the file instead of retrying this upload.',
            404,
          );
      }
      if (existing) {
        const value = await existing.value();
        await this.fence(owner, options.signal);
        if (
          value.filename !== filename ||
          value.mimeType !== mimeType ||
          value.blob.size !== file.size ||
          (await digest(value.blob)) !== sha256
        )
          throw new BrowserDataError('The saved upload does not match this file. Its existing data was retained.', 409);
        await this.fence(owner, options.signal);
      }
      const created = !existing;
      const record =
        existing ??
        (await typed.records.create('attachment', { data: { filename, mimeType, blob: file }, tags: { uploadId } }));
      // Once a local write exists, finish its journal/receipt even if a UI abort
      // arrived during create. Retrying the same upload then reuses that record.
      await this.fence(owner);
      if (created || previous?.state !== 'saved') await this.data.rememberPendingAttachment(owner, record);
      await this.data.writeLocalState(owner, uploadKey(uploadId), { ...receipt, recordId: record.id, state: 'saved' });
      await this.fence(owner, options.signal);
      const pendingSync = await this.data.attachmentIsPending(owner, record.id);
      await this.fence(owner, options.signal);
      options.onProgress?.({ stage: 'saved', loaded: file.size, total: file.size });
      return { recordId: record.id, filename, mimeType, size: file.size, sha256, pendingSync };
    });
  }
  async read(owner: string, recordId: string, signal?: AbortSignal): Promise<FileEnvelopeData> {
    if (!validAttachmentId(recordId)) throw new BrowserDataError('Invalid attachment reference.');
    const api = await this.access(owner, signal);
    const typed = api.using(getActiveBriandProtocol());
    let record = await typed.records.read('attachment', recordId);
    await this.fence(owner, signal);
    if (!record) {
      await this.data.access(owner);
      record = await typed.records.read('attachment', { from: owner, filter: { recordId } });
      await this.fence(owner, signal);
    }
    if (!record) throw new BrowserDataError('This attachment is unavailable in your data store.', 404);
    const value = await record.value();
    await this.fence(owner, signal);
    const mimeType = await inspectAttachmentMimeType(value.blob, value.filename);
    await this.fence(owner, signal);
    return { filename: value.filename, mimeType, blob: value.blob.slice(0, value.blob.size, mimeType) };
  }
  /** Read a portable Enbox Files (`files/v1`) record and its `file/content` binary bytes. */
  async readPortableFile(
    owner: string,
    recordId: string,
    signal?: AbortSignal,
  ): Promise<{ filename: string; mimeType: string; blob: Blob }> {
    if (!validAttachmentId(recordId)) throw new BrowserDataError('Invalid file reference.');
    const api = await this.data.localAccess(owner);
    await this.fence(owner, signal);

    const loadMetadata = async () => {
      const readMeta = await api.dwn.records.read({
        from: owner,
        filter: { recordId, module: FILES_PROTOCOL_URI, modulePath: 'file' },
      });
      await this.fence(owner, signal);
      if (readMeta.status.code === 401 || readMeta.status.code === 403)
        throw new BrowserDataError('Files access is not enabled for this wallet.', readMeta.status.code);
      if (readMeta.status.code !== 200 || !readMeta.record)
        throw new BrowserDataError(
          'This file is unavailable in your data store.',
          readMeta.status.code === 404 ? 404 : 503,
        );
      if (readMeta.record.id !== recordId || typeof readMeta.record.data?.json !== 'function')
        throw new BrowserDataError('File metadata does not match the selected file identity.', 409);
      const rawMeta = await readMeta.record.data.json();
      await this.fence(owner, signal);
      if (!isRecord(rawMeta)) throw new BrowserDataError('File metadata is invalid.', 422);
      const meta = rawMeta as {
        name?: string;
        mediaType?: string;
        sha256?: string;
        currentContent?: { recordId?: string };
      };
      const contextId =
        typeof readMeta.record.contextId === 'string' && readMeta.record.contextId.trim()
          ? readMeta.record.contextId.trim()
          : undefined;
      const contentId =
        isRecord(meta.currentContent) &&
        typeof meta.currentContent.recordId === 'string' &&
        validAttachmentId(meta.currentContent.recordId)
          ? meta.currentContent.recordId
          : undefined;
      return {
        meta,
        contextId,
        contentId,
        expectedSha256: normalizePortableFileSha256(meta.sha256),
      };
    };

    const resolveFallbackContentId = async (contextId?: string): Promise<string | undefined> => {
      const children = await api.dwn.records.query({
        from: owner,
        filter: {
          module: FILES_PROTOCOL_URI,
          modulePath: 'file/content',
          contextId: contextId ?? recordId,
        },
        pagination: { limit: 10 },
      });
      await this.fence(owner, signal);
      if (children.status.code === 401 || children.status.code === 403)
        throw new BrowserDataError('Files access is not enabled for this wallet.', children.status.code);
      return (children.records ?? []).find(child =>
        matchesPortableFileContentIdentity(child, { fileRecordId: recordId, contextId }),
      )?.id;
    };

    let state = await loadMetadata();
    let contentId = state.contentId ?? (await resolveFallbackContentId(state.contextId));
    if (!contentId) throw new BrowserDataError('This file has no stored content.', 404);

    const fetchContent = async (targetContentId: string) => {
      const res = await api.dwn.records.read({
        from: owner,
        filter: { recordId: targetContentId, module: FILES_PROTOCOL_URI, modulePath: 'file/content' },
      });
      await this.fence(owner, signal);
      return res;
    };

    let readContent = await fetchContent(contentId);
    const contentValid = (res: typeof readContent, expectedContentId: string, contextId?: string) =>
      res.status.code === 200 &&
      Boolean(res.record) &&
      matchesPortableFileContentIdentity(res.record, {
        fileRecordId: recordId,
        contextId,
        contentRecordId: expectedContentId,
      });

    if (
      readContent.status.code === 404 ||
      (readContent.status.code === 200 &&
        Boolean(readContent.record) &&
        !contentValid(readContent, contentId, state.contextId))
    ) {
      const hadMismatchedContent = readContent.status.code === 200 && Boolean(readContent.record);
      state = await loadMetadata();
      contentId = state.contentId ?? (await resolveFallbackContentId(state.contextId));
      if (!contentId) {
        throw new BrowserDataError(
          hadMismatchedContent
            ? 'File content does not match the selected file identity.'
            : 'This file has no stored content.',
          hadMismatchedContent ? 409 : 404,
        );
      }
      readContent = await fetchContent(contentId);
    }

    if (readContent.status.code === 401 || readContent.status.code === 403)
      throw new BrowserDataError('Files access is not enabled for this wallet.', readContent.status.code);
    if (readContent.status.code !== 200 || !readContent.record)
      throw new BrowserDataError('File content is unavailable.', readContent.status.code === 404 ? 404 : 503);
    if (!contentValid(readContent, contentId, state.contextId))
      throw new BrowserDataError('File content does not match the selected file identity.', 409);

    const rawBlob = await readContent.record.data.blob();
    await this.fence(owner, signal);
    if (state.expectedSha256) {
      const actualSha256 = await digest(rawBlob);
      await this.fence(owner, signal);
      if (actualSha256 !== state.expectedSha256) {
        throw new BrowserDataError('File integrity check failed: content digest does not match file metadata.', 422);
      }
    }
    const filename = attachmentFilename(
      typeof state.meta.name === 'string' && state.meta.name.trim() ? state.meta.name.trim() : 'file',
    );
    const declared = attachmentMimeType(
      typeof state.meta.mediaType === 'string' && state.meta.mediaType.trim()
        ? state.meta.mediaType.trim()
        : 'application/octet-stream',
    );
    const mimeType = await inspectAttachmentMimeType(rawBlob.slice(0, rawBlob.size, declared), filename);
    await this.fence(owner, signal);
    return { filename, mimeType, blob: rawBlob.slice(0, rawBlob.size, mimeType) };
  }
  /** Explicit Remove for an unsent draft, including an upload whose local
   * create completed just before cancellation hid the returned reference. */
  async removeDraft(owner: string, uploadId: string): Promise<void> {
    if (!validUploadId(uploadId)) throw new BrowserDataError('Invalid upload identifier.');
    return this.locked(owner, uploadId, async () => {
      const api = await this.access(owner);
      const receipt = await this.data.readLocalState<UploadReceipt>(owner, uploadKey(uploadId));
      await this.fence(owner);
      let recordId = receipt?.recordId;
      if (!recordId) {
        const page = await api
          .using(getActiveBriandProtocol())
          .records.query('attachment', { filter: { tags: { uploadId } }, pagination: { limit: 2 } });
        await this.fence(owner);
        if (page.records.length > 1)
          throw new BrowserDataError('This draft has conflicting saved copies. They were retained for recovery.', 409);
        recordId = page.records[0]?.id;
      }
      if (recordId) await this.remove(owner, recordId);
      await this.fence(owner);
      if (receipt) await this.data.writeLocalState(owner, uploadKey(uploadId), { ...receipt, state: 'deleted' });
    });
  }
  async remove(
    owner: string,
    recordId: string,
    options?: {
      verifiedApi?: Awaited<ReturnType<BrowserDataClient['access']>>;
      preloadedMessages?: ({ id: string } & Record<string, unknown>)[];
    },
  ): Promise<void> {
    if (!validAttachmentId(recordId)) throw new BrowserDataError('Invalid attachment reference.');
    return this.locked(owner, 'delete:' + recordId, async () => {
      const api = options?.verifiedApi ?? (await this.access(owner));
      if (options?.verifiedApi) await this.fence(owner);
      const messages = options?.preloadedMessages ?? (await this.data.list('message', owner));
      await this.fence(owner);
      if (!options?.preloadedMessages && !this.data.readCompleteness('message', owner))
        throw new BrowserDataError(
          'The browser could not verify all attachment references. Retry deletion when connected.',
          503,
        );
      if (
        messages.some(
          message =>
            Array.isArray(message.attachments) &&
            message.attachments.some(
              (item: unknown) =>
                item && typeof item === 'object' && (item as { recordId?: unknown }).recordId === recordId,
            ),
        )
      )
        throw new BrowserDataError('This file is still referenced by a saved message.', 409);
      if (options?.verifiedApi) await this.fence(owner);
      else await this.data.access(owner);
      const typed = api.using(getActiveBriandProtocol());
      const local = await typed.records.read('attachment', recordId);
      await this.fence(owner);
      const remote = await typed.records.read('attachment', { from: owner, filter: { recordId } });
      await this.fence(owner);
      await typed.records.delete('attachment', { from: owner, recordId });
      await this.fence(owner);
      if (await typed.records.read('attachment', { from: owner, filter: { recordId } }))
        throw new BrowserDataError(
          'The attachment deletion is not confirmed yet. Retry before discarding its reference.',
          503,
        );
      await this.fence(owner);
      if (local) await typed.records.delete('attachment', { recordId });
      await this.fence(owner);
      const uploadId = local?.tags?.uploadId ?? remote?.tags?.uploadId;
      if (typeof uploadId === 'string' && validUploadId(uploadId)) {
        const receipt = await this.data.readLocalState<UploadReceipt>(owner, uploadKey(uploadId));
        if (receipt) await this.data.writeLocalState(owner, uploadKey(uploadId), { ...receipt, state: 'deleted' });
      }
      await this.data.forgetPendingAttachment(owner, recordId);
      await this.fence(owner);
    });
  }
}
export const browserAttachments = new BrowserAttachmentStore();
