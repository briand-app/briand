import { useEffect, useRef, useState } from 'react';
import { File, Film, Image as ImageIcon, LoaderCircle, Paperclip, Sparkles, X } from 'lucide-react';
import type { AttachmentRef } from '@briand/shared/attachments';
import { isImageAttachment } from '@briand/shared/attachments';
import { inspectAttachmentMimeType } from '../attachment-store';
import type { PendingAttachment } from '../attachment-analysis';
import './attachments.css';
export interface DraftAttachment extends PendingAttachment {
  status: 'ready' | 'saving' | 'saved' | 'error';
  error?: string;
}
export const fileSize = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KiB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
function DraftPreview({ file }: { file: File }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let live = true,
      created: string | undefined;
    void inspectAttachmentMimeType(file, file.name)
      .then(mime => {
        if (live && isImageAttachment(mime)) {
          created = URL.createObjectURL(file.slice(0, file.size, mime));
          setUrl(created);
        }
      })
      .catch(() => {});
    return () => {
      live = false;
      if (created) URL.revokeObjectURL(created);
    };
  }, [file]);
  return url ? (
    <img src={url} alt="" />
  ) : file.type.startsWith('video/') ? (
    <Film size={22} />
  ) : file.type.startsWith('image/') ? (
    <ImageIcon size={22} />
  ) : (
    <File size={22} />
  );
}
export function AttachmentPicker({ onFiles, disabled }: { onFiles: (files: File[]) => void; disabled: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        className="attachment-file-input"
        aria-label="Choose attachments"
        onChange={event => {
          onFiles([...(event.target.files || [])]);
          event.target.value = '';
        }}
        disabled={disabled}
      />
      <button
        type="button"
        className="attachment-picker"
        aria-label="Attach files"
        title="Attach images, documents, or videos"
        disabled={disabled}
        onClick={() => input.current?.click()}
      >
        <Paperclip size={17} />
      </button>
    </>
  );
}
export default function AttachmentComposer({
  files,
  onRemove,
  disabled,
  authorized,
  enabling,
  onEnable,
  connected,
  onQuickCapture,
}: {
  files: DraftAttachment[];
  onRemove: (id: string) => void;
  disabled: boolean;
  authorized: boolean;
  enabling: boolean;
  onEnable: () => void;
  connected: boolean;
  onQuickCapture?: () => void;
}) {
  if (!files.length) return null;
  return (
    <div className="attachment-composer">
      <ul aria-label="Selected attachments">
        {files.map(file => (
          <li className="attachment-draft" key={file.uploadId}>
            <span className="attachment-thumbnail">
              <DraftPreview file={file.file} />
            </span>
            <span className="attachment-draft-info">
              <strong>{file.file.name}</strong>
              <small>
                {fileSize(file.file.size)}
                {file.status === 'saving'
                  ? ' · Saving on this device…'
                  : file.status === 'saved'
                    ? ' · Saved locally'
                    : ''}
              </small>
              {file.error && (
                <span className="attachment-error" role="alert">
                  {file.error}
                </span>
              )}
            </span>
            {file.status === 'saving' && <LoaderCircle size={14} className="spin" />}
            <button
              type="button"
              className="icon-button"
              aria-label={`Remove ${file.file.name}`}
              disabled={disabled}
              onClick={() => onRemove(file.uploadId)}
            >
              <X size={14} />
            </button>
          </li>
        ))}
      </ul>
      {!authorized && (
        <div className="attachment-permission">
          <span>Files are saved in your Enbox Node so Briand can read them in your chats.</span>
          <button type="button" className="button secondary" disabled={disabled || enabling} onClick={onEnable}>
            {enabling && <LoaderCircle size={14} className="spin" />}
            {connected ? 'Enable attachments' : 'Connect wallet'}
          </button>
        </div>
      )}
      {authorized && onQuickCapture && (
        <div className="attachment-quick-capture">
          <button
            type="button"
            className="button secondary small"
            disabled={disabled || enabling}
            onClick={onQuickCapture}
          >
            <Sparkles size={13} /> Quick capture
          </button>
          <small>Auto-detect collection &amp; stage a Save card</small>
        </div>
      )}
      <small className="attachment-limits">Up to 4 files (25 MiB each, 30 MiB total).</small>
    </div>
  );
}
export function applyAttachmentProgress(
  files: DraftAttachment[],
  event: { uploadId: string; stage?: string; ref?: AttachmentRef; error?: string },
) {
  return files.map(file =>
    file.uploadId === event.uploadId
      ? {
          ...file,
          ...(event.ref ? { ref: event.ref } : {}),
          status: event.error
            ? ('error' as const)
            : event.stage === 'saved'
              ? ('saved' as const)
              : event.stage === 'saving'
                ? ('saving' as const)
                : file.status,
          error: event.error,
        }
      : file,
  );
}
