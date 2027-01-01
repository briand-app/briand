import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createFileEnvelopeUrlStore, type FileEnvelopeUrlLease, type FileEnvelopeUrlStore } from '@enbox/browser';
import {
  Download,
  Eye,
  File as FileIcon,
  FileText,
  Files,
  Film,
  Image as ImageIcon,
  LayoutGrid,
  List,
  LoaderCircle,
  LockKeyhole,
  MessageCircle,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { isSafeInlineImageMime, isSafeInlineVideoMime } from '@briand/shared/files-protocol';
import { formatBytes } from '../format';
import { CopyButton, EmptyState, InitialTile, Modal, errorText, timeAgo } from '../shared/ui';
import { errorStatusOf } from '../error-text';
import { observeRecords } from './library-reader';
import {
  browserFiles,
  classifyFileCategory,
  createFilePreviewMetadataCache,
  extractFilePreviewMetadata,
  FILES_URL_STORE_MAX_BYTES,
  FILES_URL_STORE_MAX_ENTRIES,
  matchesFileSearch,
  type FileCategory,
  type FilePreviewMetadataCache,
  type PortableFilePreviewMetadata,
  type PortableFileRecord,
} from './files-store';
import './files-explorer.css';

interface UrlStoreRequest {
  owner: string;
  recordId: string;
  contentRecordId?: string;
  contextId?: string;
  name: string;
  mediaType: string;
  sha256?: string;
}

const urlStoreCacheKey = (req: UrlStoreRequest): string =>
  JSON.stringify([req.owner, req.recordId, req.contentRecordId ?? '', req.contextId ?? '', req.sha256 ?? '']);

const FILTER_OPTIONS: ReadonlyArray<{ id: FileCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'videos', label: 'Videos' },
  { id: 'images', label: 'Images' },
  { id: 'documents', label: 'Documents' },
];

function fileCategoryIcon(file: PortableFileRecord, size = 20) {
  const category = classifyFileCategory(file.mediaType);
  if (category === 'videos') return <Film size={size} />;
  if (category === 'images') return <ImageIcon size={size} />;
  if (
    file.mediaType === 'application/pdf' ||
    file.mediaType.startsWith('text/') ||
    file.mediaType === 'application/json'
  ) {
    return <FileText size={size} />;
  }
  return <FileIcon size={size} />;
}

function shortMediaLabel(mediaType: string): string {
  const sub = mediaType.split('/')[1] ?? mediaType;
  if (sub === 'octet-stream') return 'Binary';
  if (sub === 'plain') return 'TXT';
  if (sub === 'markdown') return 'MD';
  if (sub === 'svg+xml') return 'SVG';
  if (sub === 'pdf') return 'PDF';
  if (sub.length <= 8) return sub.toUpperCase();
  return mediaType;
}

function triggerAnchorDownload(url: string, filename: string): void {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export default function FilesExplorer({
  ownerDid,
  focusedRecordId,
  onFocusRecordId,
  onAuthorized,
  onAsk,
}: {
  ownerDid: string;
  focusedRecordId?: string;
  onFocusRecordId?(recordId?: string): void;
  onAuthorized?(): void;
  onAsk?(prompt: string): void;
}) {
  const [authorized, setAuthorized] = useState<boolean | null>(null);
  const [files, setFiles] = useState<PortableFileRecord[]>([]);
  const [listPartial, setListPartial] = useState<{ skippedCount: number; truncated: boolean }>({
    skippedCount: 0,
    truncated: false,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<FileCategory>('all');
  const [compact, setCompact] = useState(false);

  const [unlocking, setUnlocking] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  // Preview modal state
  const [previewFile, setPreviewFile] = useState<PortableFileRecord | null>(null);
  const [previewLease, setPreviewLease] = useState<FileEnvelopeUrlLease | null>(null);
  const [previewMeta, setPreviewMeta] = useState<PortableFilePreviewMetadata | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [missingFocusedId, setMissingFocusedId] = useState<string | null>(null);

  // Delete confirmation modal state
  const [deletingFile, setDeletingFile] = useState<PortableFileRecord | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const uploadInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const activeLeaseRef = useRef<FileEnvelopeUrlLease | null>(null);
  const activeLeaseKeyRef = useRef<string | null>(null);
  const previewGenRef = useRef(0);
  const afterMutationRef = useRef<(() => void) | undefined>(undefined);
  const handledFocusRef = useRef<string | undefined>(undefined);
  const previewMetaCacheRef = useRef<FilePreviewMetadataCache>(createFilePreviewMetadataCache());

  const [urlStoreResource, setUrlStoreResource] = useState<{
    owner: string;
    store: FileEnvelopeUrlStore<UrlStoreRequest>;
  }>();
  const urlStore = urlStoreResource?.owner === ownerDid ? urlStoreResource.store : undefined;

  const releasePreviewLease = useCallback(() => {
    videoRef.current?.pause();
    activeLeaseRef.current?.release();
    activeLeaseRef.current = null;
    activeLeaseKeyRef.current = null;
    setPreviewLease(null);
  }, []);

  useEffect(() => {
    const metaCache = previewMetaCacheRef.current;
    metaCache.clear();
    const store = createFileEnvelopeUrlStore<UrlStoreRequest>({
      key: urlStoreCacheKey,
      read: async (req, signal) => {
        const loaded = await browserFiles.read(req.owner, req.recordId, {
          contentRecordId: req.contentRecordId,
          contextId: req.contextId,
          name: req.name,
          mediaType: req.mediaType,
          sha256: req.sha256,
          signal,
        });
        metaCache.set(urlStoreCacheKey(req), extractFilePreviewMetadata(loaded));
        return {
          filename: loaded.filename,
          mimeType: loaded.mimeType,
          blob: loaded.blob,
        };
      },
      blobForUrl: value =>
        isSafeInlineImageMime(value.mimeType) || isSafeInlineVideoMime(value.mimeType)
          ? value.blob
          : value.blob.slice(0, value.blob.size, 'application/octet-stream'),
      maxEntries: FILES_URL_STORE_MAX_ENTRIES,
      maxBytes: FILES_URL_STORE_MAX_BYTES,
    });
    setUrlStoreResource({ owner: ownerDid, store });
    return () => {
      previewGenRef.current++;
      releasePreviewLease();
      metaCache.clear();
      store.dispose();
    };
  }, [ownerDid, releasePreviewLease]);

  const loadFiles = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const allowed = await browserFiles.checkAccess(ownerDid, 'read');
        if (signal?.aborted) return;
        setAuthorized(allowed);
        if (!allowed) {
          setFiles([]);
          setListPartial({ skippedCount: 0, truncated: false });
          setError('');
          return;
        }
        const result = await browserFiles.list(ownerDid, signal);
        if (signal?.aborted) return;
        setFiles(result.files);
        setListPartial({ skippedCount: result.skippedCount, truncated: result.truncated });
        setError('');
      } catch (problem) {
        if (signal?.aborted) return;
        const status = errorStatusOf(problem);
        if (status === 401 || status === 403) {
          setAuthorized(false);
          setFiles([]);
          setListPartial({ skippedCount: 0, truncated: false });
          setError('');
        } else {
          setError(errorText(problem));
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [ownerDid],
  );

  useEffect(() => {
    setLoading(true);
    let controller: AbortController | undefined;
    const run = () => {
      controller?.abort();
      controller = new AbortController();
      void loadFiles(controller.signal);
    };
    const initial = window.setTimeout(run, 0);
    const observer = observeRecords(ownerDid, run);
    afterMutationRef.current = observer.afterSave;
    return () => {
      window.clearTimeout(initial);
      controller?.abort();
      afterMutationRef.current = undefined;
      observer.stop();
    };
  }, [ownerDid, loadFiles]);

  const requestKey = useCallback(
    (file: PortableFileRecord): UrlStoreRequest => ({
      owner: ownerDid,
      recordId: file.id,
      contentRecordId: file.currentContentId,
      contextId: file.contextId,
      name: file.name,
      mediaType: file.mediaType,
      sha256: file.sha256,
    }),
    [ownerDid],
  );

  const openPreview = useCallback(
    async (file: PortableFileRecord, options?: { syncUrl?: boolean }) => {
      const gen = ++previewGenRef.current;
      releasePreviewLease();
      setPreviewFile(file);
      setPreviewMeta(null);
      setPreviewError('');
      setPreviewLoading(true);
      setMissingFocusedId(null);
      if (options?.syncUrl !== false) {
        onFocusRecordId?.(file.id);
      }
      if (!urlStore) return;
      const req = requestKey(file);
      const cacheKey = urlStoreCacheKey(req);
      let acquired: FileEnvelopeUrlLease | undefined;
      try {
        acquired = await urlStore.acquire(req);
        if (previewGenRef.current !== gen) {
          acquired?.release();
          return;
        }
        if (!acquired) throw new Error('This file is unavailable in your data store.');
        activeLeaseRef.current = acquired;
        activeLeaseKeyRef.current = cacheKey;
        setPreviewLease(acquired);
        const cachedMeta = previewMetaCacheRef.current.get(cacheKey);
        if (cachedMeta) {
          setPreviewMeta(cachedMeta);
        } else {
          const fallbackKind = isSafeInlineImageMime(acquired.mimeType)
            ? 'image'
            : isSafeInlineVideoMime(acquired.mimeType)
              ? 'video'
              : 'download';
          setPreviewMeta({
            filename: acquired.filename,
            declaredMimeType: file.mediaType,
            mimeType: acquired.mimeType,
            byteLength: file.byteLength ?? 0,
            previewKind: fallbackKind,
            downloadOnly: fallbackKind === 'download',
          });
        }
      } catch (problem) {
        acquired?.release();
        if (previewGenRef.current === gen) {
          setPreviewError(errorText(problem));
        }
      } finally {
        if (previewGenRef.current === gen) {
          setPreviewLoading(false);
        }
      }
    },
    [onFocusRecordId, releasePreviewLease, requestKey, urlStore],
  );

  const closePreview = useCallback(() => {
    previewGenRef.current++;
    releasePreviewLease();
    setPreviewFile(null);
    setPreviewMeta(null);
    setPreviewError('');
    setPreviewLoading(false);
    onFocusRecordId?.(undefined);
  }, [onFocusRecordId, releasePreviewLease]);

  // Auto-open deep-linked file (`?view=data&module=...files/v1&record=<id>`) once loaded.
  useEffect(() => {
    if (!focusedRecordId) {
      handledFocusRef.current = undefined;
      setMissingFocusedId(null);
      return;
    }
    if (loading || authorized !== true || !urlStore) return;
    if (handledFocusRef.current === focusedRecordId) return;
    const target = files.find(item => item.id === focusedRecordId);
    handledFocusRef.current = focusedRecordId;
    if (target) {
      setMissingFocusedId(null);
      void openPreview(target, { syncUrl: false });
    } else {
      setMissingFocusedId(focusedRecordId);
    }
  }, [focusedRecordId, loading, authorized, urlStore, files, openPreview]);

  const handleDownload = useCallback(
    async (file: PortableFileRecord) => {
      if (downloadingId === file.id || !urlStore) return;
      const req = requestKey(file);
      const cacheKey = urlStoreCacheKey(req);
      // Reuse open preview lease directly if this exact verified file revision is currently previewed.
      if (previewFile?.id === file.id && activeLeaseRef.current && activeLeaseKeyRef.current === cacheKey) {
        triggerAnchorDownload(activeLeaseRef.current.url, activeLeaseRef.current.filename);
        return;
      }
      setDownloadingId(file.id);
      setError('');
      let lease: FileEnvelopeUrlLease | undefined;
      try {
        lease = await urlStore.acquire(req);
        if (!lease) throw new Error('This file is unavailable in your data store.');
        triggerAnchorDownload(lease.url, lease.filename);
        lease.releaseAfter(1000);
      } catch (problem) {
        lease?.release();
        const message = errorText(problem);
        setError(message);
        if (previewFile?.id === file.id) {
          setPreviewError(message);
        }
      } finally {
        setDownloadingId(current => (current === file.id ? null : current));
      }
    },
    [downloadingId, previewFile?.id, requestKey, urlStore],
  );

  const handleUnlock = async () => {
    setUnlocking(true);
    setError('');
    setNotice('');
    try {
      await browserFiles.ensureAccess(ownerDid, 'read', 'Browse and preview your saved Enbox Files.');
      onAuthorized?.();
      setLoading(true);
      await loadFiles();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setUnlocking(false);
    }
  };

  const handleUploadChange = async (fileList: FileList | null) => {
    const picked = fileList?.[0];
    if (!picked) return;
    setUploading(true);
    setError('');
    setNotice('');
    try {
      const created = await browserFiles.upload(ownerDid, picked);
      setFiles(prev => [created, ...prev.filter(item => item.id !== created.id)]);
      setAuthorized(true);
      setNotice(`Uploaded ${created.name}.`);
      onAuthorized?.();
      afterMutationRef.current?.();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setUploading(false);
      if (uploadInputRef.current) uploadInputRef.current.value = '';
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingFile || deletingBusy) return;
    const target = deletingFile;
    setDeletingBusy(true);
    setDeleteError('');
    try {
      await browserFiles.remove(ownerDid, target.id);
      const req = requestKey(target);
      urlStore?.invalidate(req);
      previewMetaCacheRef.current.delete(urlStoreCacheKey(req));
      if (previewFile?.id === target.id) closePreview();
      setFiles(prev => prev.filter(item => item.id !== target.id));
      setDeletingFile(null);
      setNotice(`Deleted ${target.name}.`);
      afterMutationRef.current?.();
    } catch (problem) {
      setDeleteError(errorText(problem));
    } finally {
      setDeletingBusy(false);
    }
  };

  const counts = useMemo(() => {
    const acc: Record<FileCategory, number> = { all: files.length, videos: 0, images: 0, documents: 0 };
    for (const file of files) {
      acc[classifyFileCategory(file.mediaType)] += 1;
    }
    return acc;
  }, [files]);

  const visibleFiles = useMemo(
    () =>
      files.filter(file => {
        if (category !== 'all' && classifyFileCategory(file.mediaType) !== category) return false;
        return matchesFileSearch(file, search);
      }),
    [files, category, search],
  );

  const previewKind = previewMeta?.previewKind ?? 'download';
  const showInlineImage = Boolean(
    previewLease && previewKind === 'image' && isSafeInlineImageMime(previewLease.mimeType),
  );
  const showInlineVideo = Boolean(
    previewLease && previewKind === 'video' && isSafeInlineVideoMime(previewLease.mimeType),
  );
  const showTextPreview = Boolean(previewMeta && previewKind === 'text' && previewMeta.textPreview !== undefined);

  if (loading && authorized === null) {
    return (
      <p className="directory-message" role="status">
        <LoaderCircle size={15} className="spin" /> Loading files…
      </p>
    );
  }

  if (authorized === false) {
    return (
      <section className="files-explorer" aria-label="Files explorer">
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
        <EmptyState
          icon={<LockKeyhole size={20} />}
          title="Allow access to Files"
          action={
            <button type="button" className="button primary" disabled={unlocking} onClick={() => void handleUnlock()}>
              {unlocking ? (
                <>
                  <LoaderCircle size={15} className="spin" /> Waiting for wallet…
                </>
              ) : (
                'Allow access'
              )}
            </button>
          }
        >
          Saved videos, images, and documents live encrypted in your Enbox Node. Allow reading Files to browse, preview,
          and manage them here.
        </EmptyState>
      </section>
    );
  }

  return (
    <section className="files-explorer" aria-label="Files explorer">
      <input
        ref={uploadInputRef}
        type="file"
        className="sr-only"
        aria-label="Choose a file to upload"
        disabled={uploading}
        onChange={event => void handleUploadChange(event.target.files)}
      />

      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="inline-notice" role="status">
          {notice}
        </p>
      )}
      {missingFocusedId && (
        <div className="inline-warning files-missing-banner" role="status" data-testid="file-unavailable">
          <strong>This linked file is no longer available.</strong>
          <p className="field-hint">It may have been deleted from your Enbox Node.</p>
        </div>
      )}

      <div className="files-toolbar">
        <label className="module-search">
          <Search size={18} />
          <input
            ref={searchInputRef}
            type="search"
            aria-label="Search files"
            placeholder="Search files by name, description, or type…"
            value={search}
            onChange={event => setSearch(event.target.value)}
          />
          {search && (
            <button
              type="button"
              className="icon-button"
              aria-label="Clear file search"
              onClick={() => {
                setSearch('');
                searchInputRef.current?.focus();
              }}
            >
              <X size={16} />
            </button>
          )}
        </label>

        <div className="files-toolbar-actions">
          <button
            type="button"
            className="button primary"
            disabled={uploading}
            onClick={() => uploadInputRef.current?.click()}
          >
            {uploading ? <LoaderCircle size={15} className="spin" /> : <Upload size={15} />}
            {uploading ? 'Uploading…' : 'Upload file'}
          </button>

          <div className="segmented is-icons" role="group" aria-label="File layout">
            <button
              type="button"
              aria-label="Grid view"
              title="Grid view"
              aria-pressed={!compact}
              onClick={() => setCompact(false)}
            >
              <LayoutGrid size={17} />
            </button>
            <button
              type="button"
              aria-label="List view"
              title="List view"
              aria-pressed={compact}
              onClick={() => setCompact(true)}
            >
              <List size={18} />
            </button>
          </div>
        </div>
      </div>

      <div className="files-filter-bar">
        <div className="files-filter-pills" role="group" aria-label="Filter files by type">
          {FILTER_OPTIONS.map(option => (
            <button
              key={option.id}
              type="button"
              className={`files-filter-pill${category === option.id ? ' is-active' : ''}`}
              aria-pressed={category === option.id}
              onClick={() => setCategory(option.id)}
            >
              <span>{option.label}</span>
              <span className="files-filter-count">{counts[option.id]}</span>
            </button>
          ))}
        </div>
        <span className="files-count-summary" aria-live="polite">
          {visibleFiles.length === files.length
            ? `${files.length} ${files.length === 1 ? 'file' : 'files'}`
            : `${visibleFiles.length} of ${files.length} files`}
        </span>
      </div>

      {(listPartial.skippedCount > 0 || listPartial.truncated) && (
        <p className="files-partial-notice" role="note" data-testid="files-partial-notice">
          {listPartial.skippedCount > 0 && listPartial.truncated
            ? `Showing the first ${files.length} readable files. ${listPartial.skippedCount} ${
                listPartial.skippedCount === 1 ? 'entry' : 'entries'
              } couldn’t be read and older files aren’t listed here.`
            : listPartial.skippedCount > 0
              ? `${listPartial.skippedCount} ${
                  listPartial.skippedCount === 1 ? 'file couldn’t' : 'files couldn’t'
                } be read and ${listPartial.skippedCount === 1 ? 'was' : 'were'} skipped.`
              : `Showing the newest ${files.length} files. Additional older files aren’t listed here.`}
        </p>
      )}

      {loading && files.length === 0 ? (
        <p className="directory-message" role="status">
          <LoaderCircle size={15} className="spin" /> Loading files…
        </p>
      ) : files.length === 0 ? (
        <EmptyState
          icon={<Files size={22} />}
          title="No saved files yet"
          action={
            <div className="files-empty-actions">
              <button
                type="button"
                className="button primary"
                disabled={uploading}
                onClick={() => uploadInputRef.current?.click()}
              >
                <Upload size={15} /> Upload file
              </button>
              {onAsk && (
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => onAsk('Help me organize and save files in my Enbox Files collection. ')}
                >
                  <MessageCircle size={15} /> Ask Briand
                </button>
              )}
            </div>
          }
        >
          Generated videos, images, receipts, and documents saved from chat or uploaded here stay encrypted in your
          Enbox Node (up to 25 MiB per upload).
        </EmptyState>
      ) : visibleFiles.length === 0 ? (
        <div className="empty-box" role="status">
          <h2>No matching files</h2>
          <p>Try a different search term or type filter.</p>
          <button
            type="button"
            className="text-button"
            onClick={() => {
              setSearch('');
              setCategory('all');
              searchInputRef.current?.focus();
            }}
          >
            Clear filters
          </button>
        </div>
      ) : (
        <div className="files-grid" data-layout={compact ? 'list' : 'grid'}>
          {visibleFiles.map(file => {
            const when = file.updatedAt || file.createdAt;
            const isDownloading = downloadingId === file.id;
            return (
              <article key={file.id} className="file-card" data-file-id={file.id}>
                <button
                  type="button"
                  className="file-card-main"
                  onClick={() => void openPreview(file)}
                  aria-label={`Preview ${file.name}`}
                >
                  <InitialTile label={file.name} hueKey={file.id} size={compact ? 'md' : 'lg'}>
                    {fileCategoryIcon(file, compact ? 18 : 22)}
                  </InitialTile>
                  <span className="file-card-body">
                    <strong title={file.name}>{file.name}</strong>
                    <small className="file-card-meta">
                      <span>{shortMediaLabel(file.mediaType)}</span>
                      {file.byteLength !== undefined && <span>{formatBytes(file.byteLength)}</span>}
                      {when && <span>{timeAgo(when)}</span>}
                    </small>
                    {file.description && <small className="file-card-description">{file.description}</small>}
                    {file.labels.length > 0 && (
                      <span className="file-card-labels">
                        {file.labels.slice(0, 4).map(label => (
                          <span key={label} className="file-label-chip">
                            {label}
                          </span>
                        ))}
                      </span>
                    )}
                  </span>
                </button>
                <div className="file-card-actions">
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Preview ${file.name}`}
                    title="Preview"
                    onClick={() => void openPreview(file)}
                  >
                    <Eye size={16} />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Download ${file.name}`}
                    title="Download"
                    disabled={isDownloading}
                    onClick={() => void handleDownload(file)}
                  >
                    {isDownloading ? <LoaderCircle size={16} className="spin" /> : <Download size={16} />}
                  </button>
                  <button
                    type="button"
                    className="icon-button file-delete-trigger"
                    aria-label={`Delete ${file.name}`}
                    title="Delete"
                    onClick={() => {
                      setDeleteError('');
                      setDeletingFile(file);
                    }}
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {previewFile && (
        <Modal
          title={previewFile.name}
          subtitle={[
            previewFile.byteLength !== undefined ? formatBytes(previewFile.byteLength) : '',
            previewFile.mediaType,
            previewFile.updatedAt || previewFile.createdAt
              ? `Saved ${timeAgo(previewFile.updatedAt || previewFile.createdAt)}`
              : '',
          ]
            .filter(Boolean)
            .join(' · ')}
          wide
          className="file-preview-modal"
          onClose={closePreview}
        >
          <div className="file-preview-stage">
            {previewLoading ? (
              <div className="file-preview-status" role="status">
                <LoaderCircle size={20} className="spin" />
                <span>Decrypting {previewFile.name}…</span>
              </div>
            ) : previewError ? (
              <div className="file-preview-error">
                <p className="inline-error" role="alert">
                  {previewError}
                </p>
                <button
                  type="button"
                  className="button secondary small"
                  onClick={() => void openPreview(previewFile, { syncUrl: false })}
                >
                  Retry preview
                </button>
              </div>
            ) : showInlineImage && previewLease ? (
              <img
                className="file-preview-image"
                src={previewLease.url}
                alt={previewFile.name}
                onError={() =>
                  setPreviewError('This image could not be displayed. You can download the original file.')
                }
              />
            ) : showInlineVideo && previewLease ? (
              <video
                ref={videoRef}
                className="file-preview-video"
                src={previewLease.url}
                controls
                playsInline
                preload="metadata"
                onError={() =>
                  setPreviewError('This browser could not play the video. You can download the original file.')
                }
              />
            ) : showTextPreview && previewMeta ? (
              <div className="file-preview-text-wrap">
                <pre className="file-preview-text">{previewMeta.textPreview}</pre>
                {previewMeta.textTruncated && (
                  <p className="field-hint">Showing the first 256 KiB. Download to inspect the full file.</p>
                )}
              </div>
            ) : (
              <div className="file-preview-download-only">
                <InitialTile label={previewFile.name} hueKey={previewFile.id} size="lg">
                  {fileCategoryIcon(previewFile, 24)}
                </InitialTile>
                <p>
                  <strong>Preview isn’t shown inline for this file type.</strong>
                </p>
                <p className="field-hint">Download {previewFile.name} to open it safely on your device.</p>
              </div>
            )}
          </div>

          {(previewFile.description || previewFile.notes || previewFile.labels.length > 0 || previewFile.sha256) && (
            <dl className="file-preview-details">
              {previewFile.description && (
                <div>
                  <dt>Description</dt>
                  <dd>{previewFile.description}</dd>
                </div>
              )}
              {previewFile.notes && (
                <div>
                  <dt>Notes</dt>
                  <dd>{previewFile.notes}</dd>
                </div>
              )}
              {previewFile.labels.length > 0 && (
                <div>
                  <dt>Labels</dt>
                  <dd className="file-card-labels">
                    {previewFile.labels.map(label => (
                      <span key={label} className="file-label-chip">
                        {label}
                      </span>
                    ))}
                  </dd>
                </div>
              )}
              {previewFile.sha256 && (
                <div>
                  <dt>SHA-256</dt>
                  <dd className="file-preview-hash">
                    <code>{previewFile.sha256.slice(0, 16)}…</code>
                    <CopyButton text={previewFile.sha256} label="Copy hash" />
                  </dd>
                </div>
              )}
            </dl>
          )}

          <div className="modal-actions file-preview-actions">
            <button
              type="button"
              className="button destructive"
              onClick={() => {
                setDeleteError('');
                setDeletingFile(previewFile);
              }}
            >
              <Trash2 size={15} /> Delete
            </button>
            <div className="file-preview-actions-right">
              <button type="button" className="button secondary" onClick={closePreview}>
                Close
              </button>
              <button
                type="button"
                className="button primary"
                disabled={downloadingId === previewFile.id || previewLoading}
                onClick={() => void handleDownload(previewFile)}
              >
                {downloadingId === previewFile.id ? (
                  <LoaderCircle size={15} className="spin" />
                ) : (
                  <Download size={15} />
                )}
                Download
              </button>
            </div>
          </div>
        </Modal>
      )}

      {deletingFile && (
        <Modal
          title="Delete this file?"
          description={`“${deletingFile.name}” will be permanently removed from your Enbox Node.`}
          closeDisabled={deletingBusy}
          onClose={() => {
            if (!deletingBusy) {
              setDeletingFile(null);
              setDeleteError('');
            }
          }}
        >
          <p className="field-hint">
            Both the file metadata and its encrypted contents will be deleted. Records in other collections that link to
            this file will keep their fields, but the attachment will no longer open.
          </p>
          {deleteError && (
            <p className="inline-error" role="alert">
              {deleteError}
            </p>
          )}
          <div className="modal-actions">
            <button
              type="button"
              className="button secondary"
              disabled={deletingBusy}
              onClick={() => {
                setDeletingFile(null);
                setDeleteError('');
              }}
            >
              Keep file
            </button>
            <button
              type="button"
              className="button destructive"
              disabled={deletingBusy}
              onClick={() => void handleConfirmDelete()}
            >
              {deletingBusy ? <LoaderCircle size={15} className="spin" /> : <Trash2 size={15} />}{' '}
              {deletingBusy ? 'Deleting…' : deleteError ? 'Retry delete' : 'Delete file'}
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}
