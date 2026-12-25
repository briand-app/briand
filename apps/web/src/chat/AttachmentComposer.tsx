import { useEffect, useRef, useState } from 'react';
import { File, Film, Image as ImageIcon, LoaderCircle, Paperclip, Sparkles, X } from 'lucide-react';
import type { AttachmentRef } from '@briand/shared/attachments';
import { isImageAttachment } from '@briand/shared/attachments';
import { inspectAttachmentMimeType } from '../attachment-store';
import { formatBytes } from '../format';
import type { DraftAttachment } from './types';
import './chat-workspace.css';

export type { DraftAttachment };
export const fileSize = formatBytes;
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
        <Paperclip size={17} /> <span>Attach</span>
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
  onSuggest,
  onQuickCapture,
}: {
  files: DraftAttachment[];
  onRemove: (id: string) => void;
  disabled: boolean;
  authorized: boolean;
  enabling: boolean;
  onEnable: () => void;
  connected: boolean;
  onSuggest?: (prompt: string) => void;
  onQuickCapture?: () => void;
}) {
  if (!files.length) return null;
  return (
    <div className="attachment-composer">
      <div className="attachment-summary">
        <strong>{files.length} of 4 files</strong>
        <small className="attachment-limits">
          {fileSize(files.reduce((total, item) => total + item.file.size, 0))} of 30 MiB · 25 MiB per file
        </small>
      </div>
      <ul aria-label="Selected attachments">
        {files.map(file => (
          <li className="attachment-draft" key={file.uploadId}>
            <span className="attachment-thumbnail">
              <DraftPreview file={file.file} />
            </span>
            <span className="attachment-draft-info">
              <strong title={file.file.name}>{file.file.name}</strong>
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
      {authorized && onSuggest && (
        <div className="attachment-quick-capture" role="group" aria-label="File suggestions">
          <button
            type="button"
            className="chip"
            disabled={disabled}
            onClick={() =>
              onSuggest(
                'Summarize the attached ' +
                  (files.length > 1 ? 'files' : 'file') +
                  ' and highlight the most important details.',
              )
            }
          >
            Summarize
          </button>
          {files.length > 1 && (
            <button
              type="button"
              className="chip"
              disabled={disabled}
              onClick={() => onSuggest('Compare these files and explain the key differences.')}
            >
              Compare files
            </button>
          )}
          {onQuickCapture && (
            <button
              type="button"
              className="button secondary small"
              disabled={disabled || enabling}
              onClick={onQuickCapture}
            >
              <Sparkles size={13} /> Quick capture
            </button>
          )}
          {onQuickCapture && <small>Quick capture prepares a save for review.</small>}
        </div>
      )}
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
