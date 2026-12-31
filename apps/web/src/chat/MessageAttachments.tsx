import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createFileEnvelopeUrlStore, type FileEnvelopeUrlLease, type FileEnvelopeUrlStore } from '@enbox/browser';
import { Download, Eye, File, Film, Image as ImageIcon, LoaderCircle, X } from 'lucide-react';
import { browserAttachments } from '../attachment-store';
import { browserData } from '../enbox';
import {
  MAX_ASSISTANT_ATTACHMENTS,
  isImageAttachment,
  isVideoAttachment,
  sanitizeAssistantAttachmentRefs,
  sanitizeAttachmentRefs,
  type AttachmentRef,
} from '@briand/shared/attachments';
import { fileSize } from './AttachmentComposer';
import { shouldAutoPreviewMedia, shouldAutoPreviewVideo } from './media-helpers';
import './chat-workspace.css';
const video = (mime: string) => isVideoAttachment(mime);
interface Request {
  owner: string;
  recordId: string;
}
function AttachmentCard({
  attachment,
  owner,
  store,
  autoPreview = false,
}: {
  attachment: AttachmentRef;
  owner: string;
  store: FileEnvelopeUrlStore<Request>;
  autoPreview?: boolean;
}) {
  const [lease, setLease] = useState<FileEnvelopeUrlLease>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const live = useRef(true);
  const requestGen = useRef(0);
  const pendingGen = useRef<number | null>(null);
  const activeLease = useRef<FileEnvelopeUrlLease | undefined>(undefined);
  const player = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      requestGen.current++;
      pendingGen.current = null;
      player.current?.pause();
      activeLease.current?.release();
      activeLease.current = undefined;
      setLease(undefined);
      setLoading(false);
    };
  }, [owner, attachment.recordId, store]);
  async function open(download = false, isCancelled?: () => boolean) {
    if (pendingGen.current !== null) return;
    const gen = ++requestGen.current;
    pendingGen.current = gen;
    const stale = () => !live.current || requestGen.current !== gen || Boolean(isCancelled?.());
    setLoading(true);
    setError('');
    let loaded: FileEnvelopeUrlLease | undefined;
    try {
      await browserData.localAccess(owner);
      loaded = lease || (await store.acquire({ owner, recordId: attachment.recordId }));
      await browserData.localAccess(owner);
      if (stale()) {
        if (loaded && loaded !== lease && loaded !== activeLease.current) loaded.release();
        return;
      }
      if (!loaded) throw new Error('This attachment is unavailable in your data store.');
      if (download) {
        const link = document.createElement('a');
        link.href = loaded.url;
        link.download = loaded.filename;
        link.rel = 'noopener noreferrer';
        link.click();
        if (loaded !== lease && loaded !== activeLease.current) loaded.releaseAfter(1000);
      } else {
        if (!isImageAttachment(loaded.mimeType) && !video(loaded.mimeType))
          throw new Error('This format is available as a download only.');
        activeLease.current = loaded;
        setLease(loaded);
      }
    } catch (problem) {
      if (loaded && loaded !== lease && loaded !== activeLease.current) loaded.release();
      if (!stale()) setError(problem instanceof Error ? problem.message : 'The attachment could not be loaded.');
    } finally {
      if (pendingGen.current === gen) {
        pendingGen.current = null;
        if (live.current) setLoading(false);
      }
    }
  }
  function close() {
    player.current?.pause();
    activeLease.current?.release();
    activeLease.current = undefined;
    setLease(undefined);
  }
  const previewable = isImageAttachment(attachment.mimeType) || video(attachment.mimeType);
  const inlineImage = autoPreview && isImageAttachment(attachment.mimeType);
  const inlineVideo = shouldAutoPreviewVideo(autoPreview, attachment.mimeType);
  const inlineMedia = shouldAutoPreviewMedia(autoPreview, attachment.mimeType);
  useEffect(() => {
    if (!inlineMedia) return;
    let cancelled = false;
    void open(false, () => cancelled);
    return () => {
      cancelled = true;
      requestGen.current++;
      pendingGen.current = null;
      setLoading(false);
    };
  }, [inlineMedia, owner, attachment.recordId, store]);
  if (inlineMedia) {
    return (
      <li className="message-attachment message-attachment-inline">
        {lease && inlineImage && isImageAttachment(lease.mimeType) ? (
          <img
            className="message-attachment-image message-attachment-image-inline"
            src={lease.url}
            alt={attachment.filename}
            onError={() => setError('This image could not be displayed. You can download the original file.')}
          />
        ) : lease && inlineVideo && video(lease.mimeType) ? (
          <video
            ref={player}
            className="message-attachment-video message-attachment-video-inline"
            src={lease.url}
            controls
            playsInline
            preload="metadata"
            onError={() => setError('This browser could not play the video. You can download the original file.')}
          />
        ) : loading ? (
          <div className="message-attachment-loading" role="status">
            <LoaderCircle size={15} className="spin" />
            <span>Loading {attachment.filename}…</span>
          </div>
        ) : null}
        <div className="message-attachment-inline-footer">
          <span className="attachment-draft-info">
            <strong>{attachment.filename}</strong>
            <small>
              {fileSize(attachment.size)} · {attachment.mimeType}
            </small>
          </span>
          <span className="message-attachment-actions">
            {!lease && !loading && (
              <button className="text-button" onClick={() => void open()}>
                <Eye size={14} />
                Retry preview
              </button>
            )}
            <button className="text-button" disabled={loading} onClick={() => void open(true)}>
              <Download size={14} />
              Download {attachment.filename}
            </button>
          </span>
        </div>
        {error && (
          <p className="attachment-error" role="alert">
            {error}
          </p>
        )}
      </li>
    );
  }
  return (
    <li className="message-attachment">
      <div className="message-attachment-header">
        <span className="attachment-thumbnail">
          {isImageAttachment(attachment.mimeType) ? (
            <ImageIcon size={21} />
          ) : video(attachment.mimeType) ? (
            <Film size={21} />
          ) : (
            <File size={21} />
          )}
        </span>
        <span className="attachment-draft-info">
          <strong>{attachment.filename}</strong>
          <small>
            {fileSize(attachment.size)} · {attachment.mimeType}
          </small>
        </span>
      </div>
      <div className="message-attachment-actions">
        {previewable && !lease && (
          <button className="text-button" disabled={loading} onClick={() => void open()}>
            <Eye size={14} />
            Preview {attachment.filename}
          </button>
        )}
        {lease && (
          <button className="text-button" onClick={close}>
            <X size={14} />
            Close preview
          </button>
        )}
        <button className="text-button" disabled={loading} onClick={() => void open(true)}>
          <Download size={14} />
          Download {attachment.filename}
        </button>
        {loading && <LoaderCircle size={14} className="spin" />}
      </div>
      {lease &&
        (isImageAttachment(lease.mimeType) ? (
          <img
            className="message-attachment-image"
            src={lease.url}
            alt={attachment.filename}
            onError={() => setError('This image could not be displayed. You can download the original file.')}
          />
        ) : (
          <video
            ref={player}
            className="message-attachment-video"
            src={lease.url}
            controls
            playsInline
            preload="metadata"
            onError={() => setError('This browser could not play the video. You can download the original file.')}
          />
        ))}
      {attachment.analysis && (
        <p className={`attachment-analysis attachment-analysis-${attachment.analysis.status}`}>
          {attachment.analysis.status === 'ready'
            ? 'Analysis available'
            : attachment.analysis.status === 'blocked'
              ? 'Analysis blocked'
              : attachment.analysis.status === 'unsupported'
                ? 'Saved for download'
                : 'Analysis unavailable'}
          {attachment.analysis.coverage ? ` · ${attachment.analysis.coverage}` : ''}
        </p>
      )}
      {error && (
        <p className="attachment-error" role="alert">
          {error}
        </p>
      )}
    </li>
  );
}
/** MIME returned by the store was inspected from the original bytes. Active
 * document types are served only as octet-stream download blobs, never embeds. */
export default function MessageAttachments({
  attachments,
  ownerDid,
  enabled = true,
  autoPreview = false,
  isAssistant = autoPreview,
}: {
  attachments: unknown;
  ownerDid: string;
  enabled?: boolean;
  autoPreview?: boolean;
  isAssistant?: boolean;
}) {
  const refs = isAssistant ? sanitizeAssistantAttachmentRefs(attachments) : sanitizeAttachmentRefs(attachments);
  const browser = useSyncExternalStore(browserData.subscribe, browserData.getSnapshot, browserData.getSnapshot);
  const accessActive =
    enabled && browser.did === ownerDid && ['active', 'expiring-soon'].includes(browser.connection || '');
  const [resource, setResource] = useState<{ owner: string; store: FileEnvelopeUrlStore<Request> }>();
  useEffect(() => {
    if (!accessActive) {
      setResource(undefined);
      return;
    }
    const store = createFileEnvelopeUrlStore<Request>({
      key: request => JSON.stringify([request.owner, request.recordId]),
      read: async (request, signal) => {
        await browserData.localAccess(request.owner);
        const value = await browserAttachments.read(request.owner, request.recordId, signal);
        await browserData.localAccess(request.owner);
        signal.throwIfAborted();
        return value;
      },
      blobForUrl: value =>
        isImageAttachment(value.mimeType) || video(value.mimeType)
          ? value.blob
          : value.blob.slice(0, value.blob.size, 'application/octet-stream'),
      maxEntries: MAX_ASSISTANT_ATTACHMENTS,
      maxBytes: 40 * 1024 * 1024,
    });
    setResource({ owner: ownerDid, store });
    return () => store.dispose();
  }, [ownerDid, accessActive]);
  if (!refs.length || browser.did !== ownerDid) return null;
  if (!accessActive || resource?.owner !== ownerDid)
    return (
      <ul className="message-attachments" aria-label="Message attachments">
        {refs.map(ref => (
          <li className="message-attachment" key={ref.recordId}>
            <strong>{ref.filename}</strong>
            <p className="attachment-analysis">
              {accessActive ? 'Preparing attachment access…' : 'Enable or renew attachment access to open this file.'}
            </p>
          </li>
        ))}
      </ul>
    );
  return (
    <ul className="message-attachments" aria-label="Message attachments">
      {refs.map(ref => (
        <AttachmentCard
          key={ownerDid + ':' + ref.recordId}
          attachment={ref}
          owner={ownerDid}
          store={resource.store}
          autoPreview={autoPreview}
        />
      ))}
    </ul>
  );
}
