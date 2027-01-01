import type { Enbox } from '@enbox/browser';
import { DateSort } from '@enbox/dwn-sdk-js';
import {
  attachmentFilename,
  attachmentMimeType,
  isTextAttachment,
  MAX_ATTACHMENT_BYTES,
  validAttachmentId,
} from '@briand/shared/attachments';
import { FILES_PROTOCOL_URI, isSafeInlineImageMime, isSafeInlineVideoMime } from '@briand/shared/files-protocol';
import { isRecord, type ModuleAccess, type ProtocolBundle } from '@briand/shared/record-schema';
import { updateRemoteRecord } from '@briand/shared/remote-records';
import { inspectAttachmentMimeType } from '../attachment-store';
import { findDirectoryBundle } from '../browser-protocols';
import { mapWithConcurrency } from '../dwn-client-pacing';
import { browserData, BrowserDataError } from '../enbox';
import { errorStatusOf } from '../error-text';
import { withApprovalReason } from '../wallet-approval';

export const MAX_PORTABLE_FILE_UPLOAD_BYTES = MAX_ATTACHMENT_BYTES;
export const MAX_TEXT_PREVIEW_BYTES = 256 * 1024;
export const FILES_URL_STORE_MAX_ENTRIES = 12;
export const FILES_URL_STORE_MAX_BYTES = 96 * 1024 * 1024;

const MAX_QUERY_PAGES = 50;
const FILES_SCHEMA_URI = 'https://enbox.id/modules/files/v1/schemas/file';

const ACTIVE_DOCUMENT_MIMES = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml']);
const ACTIVE_DOCUMENT_EXT_RE = /\.(?:html?|xhtml|svg)$/i;

export type FileCategory = 'all' | 'videos' | 'images' | 'documents';
export type FilePreviewKind = 'image' | 'video' | 'text' | 'download';

export interface PortableFileRecord {
  id: string;
  contextId: string;
  dataCid?: string;
  name: string;
  mediaType: string;
  byteLength?: number;
  sha256?: string;
  description?: string;
  notes?: string;
  labels: string[];
  currentContentId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LoadedPortableFile {
  filename: string;
  /** Declared MIME type from `file` metadata (display metadata only). */
  declaredMimeType: string;
  /** Magic-byte-sniffed MIME type (security boundary for inline rendering). */
  mimeType: string;
  /** Safe Blob for object URLs: keeps inline MIME only for verified raster images/MP4/WebM; octet-stream otherwise. */
  blob: Blob;
  previewKind: FilePreviewKind;
  /** Decoded UTF-8 text preview (at most 256 KiB) when `previewKind === 'text'`. */
  textPreview?: string;
  textTruncated?: boolean;
}

export interface FilesDataClient {
  getSnapshot(): { did?: string; phase?: string; connection?: string };
  isAuthorized(protocolUri: string, access?: ModuleAccess): Promise<boolean>;
  localAccess(expectedOwner?: string): Promise<Enbox>;
  access(expectedOwner?: string): Promise<Enbox>;
  connect(additions?: ProtocolBundle[], forceRenew?: boolean, access?: ModuleAccess): Promise<unknown>;
}

const isAuthOrConflictError = (error: unknown): boolean =>
  [401, 403, 404, 409, 410].includes(errorStatusOf(error) ?? 0);

const hex = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');

async function sha256Blob(blob: Blob): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
}

export function normalizeMimeType(mediaType?: string): string {
  return attachmentMimeType(mediaType);
}

/** Classifies a file for filter pills (`Videos`, `Images`, `Documents`). Inline rendering still checks sniffed magic bytes. */
export function classifyFileCategory(mediaType?: string): Exclude<FileCategory, 'all'> {
  const mime = normalizeMimeType(mediaType);
  if (isSafeInlineVideoMime(mime) || mime.startsWith('video/')) return 'videos';
  if (isSafeInlineImageMime(mime) || mime.startsWith('image/')) return 'images';
  return 'documents';
}

export function isActiveDocumentType(mimeType: string, filename = ''): boolean {
  const normalized = normalizeMimeType(mimeType);
  if (ACTIVE_DOCUMENT_MIMES.has(normalized)) return true;
  return ACTIVE_DOCUMENT_EXT_RE.test(filename.trim());
}

export function matchesFileSearch(file: PortableFileRecord, query: string): boolean {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;
  const haystack = [file.name, file.description ?? '', file.notes ?? '', file.mediaType, ...file.labels]
    .join(' ')
    .toLowerCase();
  return trimmed.split(/\s+/).every(token => haystack.includes(token));
}

export function sortFilesNewestFirst(files: readonly PortableFileRecord[]): PortableFileRecord[] {
  return [...files].sort((a, b) => {
    const bTime = b.updatedAt || b.createdAt || '';
    const aTime = a.updatedAt || a.createdAt || '';
    return bTime.localeCompare(aTime) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
  });
}

/**
 * Inspects raw `file/content` bytes with magic-byte sniffing and builds a safe preview/download envelope:
 * - Only magic-byte-verified PNG/JPEG/WebP/GIF (`<img>`) and MP4/WebM (`<video>`) keep their inline MIME type.
 * - Valid UTF-8 plain text/code/CSV/JSON/Markdown (excluding HTML/XHTML/SVG) returns an escaped text slice (<= 256 KiB)
 *   plus an `application/octet-stream` download Blob.
 * - PDF, SVG, HTML, and all unknown/binary files are strictly download-only (`application/octet-stream`), preventing stored XSS.
 */
export async function buildSafeLoadedPortableFile(
  rawBlob: Blob,
  filename: string,
  declaredMimeType: string,
): Promise<LoadedPortableFile> {
  const safeFilename = attachmentFilename(filename);
  const declared = normalizeMimeType(declaredMimeType);
  // `file/content` records carry `application/octet-stream`; pass the declared type as a hint only so
  // `inspectAttachmentMimeType` still requires real magic bytes for images/videos/PDF and valid UTF-8 for text.
  const hintedBlob = rawBlob.type === declared ? rawBlob : rawBlob.slice(0, rawBlob.size, declared);
  const sniffed = await inspectAttachmentMimeType(hintedBlob, safeFilename);

  if (isSafeInlineImageMime(sniffed)) {
    return {
      filename: safeFilename,
      declaredMimeType: declared,
      mimeType: sniffed,
      blob: rawBlob.slice(0, rawBlob.size, sniffed),
      previewKind: 'image',
    };
  }
  if (isSafeInlineVideoMime(sniffed)) {
    return {
      filename: safeFilename,
      declaredMimeType: declared,
      mimeType: sniffed,
      blob: rawBlob.slice(0, rawBlob.size, sniffed),
      previewKind: 'video',
    };
  }

  const downloadBlob = rawBlob.slice(0, rawBlob.size, 'application/octet-stream');
  if (
    !isActiveDocumentType(declared, safeFilename) &&
    !isActiveDocumentType(sniffed, safeFilename) &&
    isTextAttachment(sniffed, safeFilename)
  ) {
    try {
      const slice = rawBlob.slice(0, MAX_TEXT_PREVIEW_BYTES);
      const bytes = new Uint8Array(await slice.arrayBuffer());
      if (!bytes.includes(0)) {
        const textPreview = new TextDecoder('utf-8', { fatal: true }).decode(bytes, {
          stream: rawBlob.size > bytes.byteLength,
        });
        return {
          filename: safeFilename,
          declaredMimeType: declared,
          mimeType: 'application/octet-stream',
          blob: downloadBlob,
          previewKind: 'text',
          textPreview,
          textTruncated: rawBlob.size > bytes.byteLength,
        };
      }
    } catch {
      // Invalid UTF-8 falls back cleanly to download-only binary.
    }
  }

  return {
    filename: safeFilename,
    declaredMimeType: declared,
    mimeType: 'application/octet-stream',
    blob: downloadBlob,
    previewKind: 'download',
  };
}

function parsePortableFileMetadata(
  record: {
    id: string;
    contextId?: string;
    dataCid?: string;
    dateCreated?: string;
    timestamp?: string;
  },
  raw: unknown,
): PortableFileRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : undefined;
  const mediaType = typeof raw.mediaType === 'string' && raw.mediaType.trim() ? raw.mediaType.trim() : undefined;
  if (!name || !mediaType) return undefined;
  const byteLength =
    typeof raw.byteLength === 'number' && Number.isFinite(raw.byteLength) && raw.byteLength >= 0
      ? raw.byteLength
      : undefined;
  const sha256 =
    typeof raw.sha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(raw.sha256) ? raw.sha256.toLowerCase() : undefined;
  const description =
    typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : undefined;
  const notes = typeof raw.notes === 'string' && raw.notes.trim() ? raw.notes.trim() : undefined;
  const labels = Array.isArray(raw.labels)
    ? [
        ...new Set(
          raw.labels
            .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
            .map(entry => entry.trim()),
        ),
      ]
    : [];
  const currentContentId =
    isRecord(raw.currentContent) &&
    typeof raw.currentContent.recordId === 'string' &&
    validAttachmentId(raw.currentContent.recordId)
      ? raw.currentContent.recordId
      : undefined;
  const createdAt =
    (typeof raw.createdAt === 'string' && raw.createdAt.trim() ? raw.createdAt.trim() : undefined) ??
    record.dateCreated ??
    record.timestamp ??
    '';
  const updatedAt = record.timestamp ?? record.dateCreated ?? createdAt;

  return {
    id: record.id,
    contextId: record.contextId ?? record.id,
    ...(record.dataCid ? { dataCid: record.dataCid } : {}),
    name,
    mediaType: normalizeMimeType(mediaType),
    ...(byteLength !== undefined ? { byteLength } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(description ? { description } : {}),
    ...(notes ? { notes } : {}),
    labels,
    ...(currentContentId ? { currentContentId } : {}),
    createdAt,
    updatedAt,
  };
}

/** Pure client-side encrypted DWN store for portable Enbox Files (`https://enbox.id/modules/files/v1`). */
export class BrowserFilesStore {
  constructor(private readonly data: FilesDataClient = browserData) {}

  private filesBundle(): ProtocolBundle {
    const bundle = findDirectoryBundle(FILES_PROTOCOL_URI);
    if (!bundle || bundle.definition.module !== FILES_PROTOCOL_URI) {
      throw new BrowserDataError('Files module definition is unavailable.', 500);
    }
    return bundle;
  }

  private assertOwner(owner: string, signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (this.data.getSnapshot().did !== owner) {
      throw new BrowserDataError('The connected wallet changed.', 409);
    }
  }

  async checkAccess(owner: string, access: ModuleAccess = 'read'): Promise<boolean> {
    if (!owner || this.data.getSnapshot().did !== owner) return false;
    return this.data.isAuthorized(FILES_PROTOCOL_URI, access);
  }

  async ensureAccess(owner: string, access: ModuleAccess = 'read', purpose?: string): Promise<void> {
    this.assertOwner(owner);
    if (await this.data.isAuthorized(FILES_PROTOCOL_URI, access)) return;
    const defaultPurpose =
      access === 'delete'
        ? 'Delete files from your Enbox Files collection.'
        : access === 'write'
          ? 'Upload and manage files in your Enbox Files collection.'
          : 'Browse and preview your saved Enbox Files.';
    await withApprovalReason({ purpose: purpose ?? defaultPurpose }, () =>
      this.data.connect([this.filesBundle()], false, access),
    );
    this.assertOwner(owner);
    if (!(await this.data.isAuthorized(FILES_PROTOCOL_URI, access))) {
      throw new BrowserDataError('Approve Files access in Enbox Wallet to continue.', 403);
    }
  }

  async list(owner: string, signal?: AbortSignal): Promise<PortableFileRecord[]> {
    this.assertOwner(owner, signal);
    if (!(await this.data.isAuthorized(FILES_PROTOCOL_URI, 'read'))) {
      throw new BrowserDataError('Files access is not enabled for this wallet.', 403);
    }
    this.assertOwner(owner, signal);

    const queryAll = async (api: Enbox, remote: boolean): Promise<PortableFileRecord[]> => {
      const seen = new Map<string, PortableFileRecord>();
      const cursors = new Set<string>();
      let cursor: unknown;
      for (let pageIndex = 0; pageIndex < MAX_QUERY_PAGES; pageIndex++) {
        this.assertOwner(owner, signal);
        const page = await api.dwn.records.query({
          ...(remote ? { from: owner } : {}),
          filter: { module: FILES_PROTOCOL_URI, modulePath: 'file' },
          dateSort: DateSort.UpdatedDescending,
          pagination: { limit: 100, ...(cursor ? { cursor: cursor as any } : {}) },
        });
        this.assertOwner(owner, signal);
        if (page.status.code === 401 || page.status.code === 403) {
          throw new BrowserDataError('Files access is not enabled for this wallet.', page.status.code);
        }
        if (page.status.code >= 300) {
          throw new BrowserDataError('Could not load your saved files from your Enbox Node.', page.status.code);
        }
        const beforeCount = seen.size;
        const decoded = await mapWithConcurrency(page.records ?? [], 8, async record => {
          this.assertOwner(owner, signal);
          try {
            const json = await record.data.json();
            return parsePortableFileMetadata(record, json);
          } catch {
            return undefined;
          }
        });
        for (const item of decoded) {
          if (item) seen.set(item.id, item);
        }
        if (!page.cursor) break;
        const cursorKey = JSON.stringify(page.cursor);
        if (cursors.has(cursorKey) || seen.size === beforeCount) break;
        cursors.add(cursorKey);
        cursor = page.cursor;
      }
      return sortFilesNewestFirst([...seen.values()]);
    };

    try {
      const api = await this.data.access(owner);
      return await queryAll(api, true);
    } catch (error) {
      if (signal?.aborted || isAuthOrConflictError(error)) throw error;
      const localApi = await this.data.localAccess(owner);
      return queryAll(localApi, false);
    }
  }

  async read(
    owner: string,
    recordId: string,
    options: {
      contentRecordId?: string;
      contextId?: string;
      name?: string;
      mediaType?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<LoadedPortableFile> {
    if (!validAttachmentId(recordId)) throw new BrowserDataError('Invalid file reference.', 400);
    const { signal } = options;
    this.assertOwner(owner, signal);

    const readFromDwn = async (api: Enbox, remote: boolean): Promise<LoadedPortableFile> => {
      const target = remote ? { from: owner } : {};
      let filename = options.name?.trim() || '';
      let declaredMimeType = options.mediaType?.trim() || '';
      let contentId =
        options.contentRecordId && validAttachmentId(options.contentRecordId) ? options.contentRecordId : undefined;
      let contextId = options.contextId;

      const loadMetadata = async () => {
        const readMeta = await api.dwn.records.read({
          ...target,
          filter: { recordId, module: FILES_PROTOCOL_URI, modulePath: 'file' },
        });
        this.assertOwner(owner, signal);
        if (readMeta.status.code === 401 || readMeta.status.code === 403) {
          throw new BrowserDataError('Files access is not enabled for this wallet.', readMeta.status.code);
        }
        if (readMeta.status.code !== 200 || !readMeta.record) {
          throw new BrowserDataError('This file is unavailable in your data store.', 404);
        }
        const meta = (await readMeta.record.data.json()) as {
          name?: string;
          mediaType?: string;
          currentContent?: { recordId?: string };
        };
        this.assertOwner(owner, signal);
        filename = typeof meta?.name === 'string' && meta.name.trim() ? meta.name.trim() : filename || 'file';
        declaredMimeType =
          typeof meta?.mediaType === 'string' && meta.mediaType.trim()
            ? meta.mediaType.trim()
            : declaredMimeType || 'application/octet-stream';
        contextId = readMeta.record.contextId ?? recordId;
        contentId =
          typeof meta?.currentContent?.recordId === 'string' && validAttachmentId(meta.currentContent.recordId)
            ? meta.currentContent.recordId
            : undefined;
      };

      if (!contentId || !filename || !declaredMimeType) {
        await loadMetadata();
      }

      const resolveFallbackContentId = async (): Promise<string | undefined> => {
        const children = await api.dwn.records.query({
          ...target,
          filter: {
            module: FILES_PROTOCOL_URI,
            modulePath: 'file/content',
            contextId: contextId ?? recordId,
          },
          dateSort: DateSort.CreatedDescending,
          pagination: { limit: 1 },
        });
        this.assertOwner(owner, signal);
        return children.records?.[0]?.id;
      };

      if (!contentId) {
        contentId = await resolveFallbackContentId();
      }
      if (!contentId) {
        throw new BrowserDataError('This file has no stored content.', 404);
      }

      let readContent = await api.dwn.records.read({
        ...target,
        filter: { recordId: contentId, module: FILES_PROTOCOL_URI, modulePath: 'file/content' },
      });
      this.assertOwner(owner, signal);

      // If caller passed a stale contentRecordId, refresh file metadata once and retry.
      if (readContent.status.code === 404 && options.contentRecordId) {
        await loadMetadata();
        if (!contentId) contentId = await resolveFallbackContentId();
        if (contentId) {
          readContent = await api.dwn.records.read({
            ...target,
            filter: { recordId: contentId, module: FILES_PROTOCOL_URI, modulePath: 'file/content' },
          });
          this.assertOwner(owner, signal);
        }
      }

      if (readContent.status.code === 401 || readContent.status.code === 403) {
        throw new BrowserDataError('Files access is not enabled for this wallet.', readContent.status.code);
      }
      if (readContent.status.code !== 200 || !readContent.record) {
        throw new BrowserDataError('File content is unavailable.', readContent.status.code === 404 ? 404 : 503);
      }

      const rawBlob = await readContent.record.data.blob();
      this.assertOwner(owner, signal);
      return buildSafeLoadedPortableFile(rawBlob, filename || 'file', declaredMimeType || 'application/octet-stream');
    };

    const api = await this.data.localAccess(owner);
    this.assertOwner(owner, signal);
    try {
      return await readFromDwn(api, true);
    } catch (error) {
      if (signal?.aborted || isAuthOrConflictError(error)) throw error;
      return readFromDwn(api, false);
    }
  }

  async upload(
    owner: string,
    file: File,
    options: { description?: string; signal?: AbortSignal } = {},
  ): Promise<PortableFileRecord> {
    const { signal } = options;
    if (!(file instanceof Blob) || file.size <= 0) {
      throw new BrowserDataError('Choose a non-empty file to upload.', 400);
    }
    if (file.size > MAX_PORTABLE_FILE_UPLOAD_BYTES) {
      throw new BrowserDataError('Each uploaded file must be at most 25 MiB.', 422);
    }
    await this.ensureAccess(owner, 'write', `Upload "${attachmentFilename(file.name)}" to your Enbox Files.`);
    this.assertOwner(owner, signal);

    const filename = attachmentFilename(file.name);
    const mediaType = await inspectAttachmentMimeType(file, filename);
    this.assertOwner(owner, signal);
    const sha256 = await sha256Blob(file);
    this.assertOwner(owner, signal);

    const api = await this.data.access(owner);
    this.assertOwner(owner, signal);

    const description =
      typeof options.description === 'string' && options.description.trim()
        ? options.description.trim().slice(0, 1000)
        : undefined;
    const createdAt = new Date().toISOString();
    const baseMeta: Record<string, unknown> = {
      name: filename,
      mediaType,
      byteLength: file.size,
      sha256,
      createdAt,
      ...(description ? { description } : {}),
    };

    // 1. Write encrypted `file` metadata record.
    const fileRes = await api.dwn.records.write({
      from: owner,
      module: FILES_PROTOCOL_URI,
      modulePath: 'file',
      schema: FILES_SCHEMA_URI,
      dataFormat: 'application/json',
      data: new Blob([JSON.stringify(baseMeta)], { type: 'application/json' }),
    });
    this.assertOwner(owner, signal);
    if (fileRes.status.code < 200 || fileRes.status.code >= 300 || !fileRes.record) {
      throw new BrowserDataError('Could not save file metadata to your Enbox Node.', fileRes.status.code);
    }
    const fileRecord = fileRes.record;

    // 2. Write immutable encrypted `file/content` binary bytes beneath `file`.
    let contentRecord;
    try {
      const contentRes = await api.dwn.records.write({
        from: owner,
        module: FILES_PROTOCOL_URI,
        modulePath: 'file/content',
        parentContextId: fileRecord.id,
        dataFormat: 'application/octet-stream',
        data: file.slice(0, file.size, 'application/octet-stream'),
      });
      if (contentRes.status.code < 200 || contentRes.status.code >= 300 || !contentRes.record) {
        throw new BrowserDataError(
          'Could not upload encrypted file contents to your Enbox Node.',
          contentRes.status.code,
        );
      }
      contentRecord = contentRes.record;
    } catch (error) {
      // Best-effort cleanup of orphaned metadata record when delete permission is already held.
      await api.dwn.records
        .delete({ from: owner, recordId: fileRecord.id, module: FILES_PROTOCOL_URI, modulePath: 'file', prune: true })
        .catch(() => {});
      throw error;
    }

    // 3. Link `currentContent` on the `file` metadata record.
    const linkedMeta = {
      ...baseMeta,
      currentContent: {
        recordId: contentRecord.id,
        moduleUri: FILES_PROTOCOL_URI,
        modulePath: 'file/content',
        contextId: `${fileRecord.id}/${contentRecord.id}`,
      },
    };
    const updatedRecord = await updateRemoteRecord(
      api,
      fileRecord,
      new Blob([JSON.stringify(linkedMeta)], { type: 'application/json' }),
    );
    this.assertOwner(owner);

    return {
      id: updatedRecord.id,
      contextId: updatedRecord.contextId ?? fileRecord.id,
      ...(updatedRecord.dataCid ? { dataCid: updatedRecord.dataCid } : {}),
      name: filename,
      mediaType,
      byteLength: file.size,
      sha256,
      ...(description ? { description } : {}),
      labels: [],
      currentContentId: contentRecord.id,
      createdAt,
      updatedAt: updatedRecord.timestamp ?? createdAt,
    };
  }

  async remove(owner: string, recordId: string): Promise<void> {
    if (!validAttachmentId(recordId)) throw new BrowserDataError('Invalid file reference.', 400);
    await this.ensureAccess(owner, 'delete', 'Delete this file from your Enbox Files collection.');
    const api = await this.data.access(owner);
    this.assertOwner(owner);

    const remoteDelete = await api.dwn.records.delete({
      from: owner,
      recordId,
      module: FILES_PROTOCOL_URI,
      modulePath: 'file',
      prune: true,
    });
    this.assertOwner(owner);
    if (![200, 202, 404, 409].includes(remoteDelete.status.code)) {
      throw new BrowserDataError('Could not delete this file from your Enbox Node.', remoteDelete.status.code);
    }

    const verify = await api.dwn.records.read({
      from: owner,
      filter: { recordId, module: FILES_PROTOCOL_URI, modulePath: 'file' },
    });
    this.assertOwner(owner);
    if (verify.status.code === 200 && verify.record) {
      throw new BrowserDataError('The deletion is not confirmed yet. Retry in a moment.', 503);
    }

    // Mirror prune locally so offline/local fallback never resurrects a deleted file.
    await api.dwn.records
      .delete({ recordId, module: FILES_PROTOCOL_URI, modulePath: 'file', prune: true })
      .catch(() => {});
  }
}

export const browserFiles = new BrowserFilesStore(browserData);
