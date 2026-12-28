import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type Dispatch,
  type DragEvent,
  type RefObject,
  type SetStateAction,
} from 'react';
import { validateAttachmentBatch } from '@briand/shared/attachments';
import { applyAttachmentProgress } from './AttachmentComposer';
import { browserAttachments } from '../attachment-store';
import { browserData } from '../enbox';
import { errorText } from '../error-text';
import { consumePendingShare, extractUrlShareParams, formatSharedDraftText } from '../share-target';
import type { WorkspaceSessionController } from '../shell/useWorkspaceSession';
import { withApprovalReason } from '../wallet-approval';
import type { DraftAttachment } from './types';

export interface ChatAttachmentsBridge {
  isBusy: () => boolean;
  onAppendSharedText: (text: string) => void;
}

export interface UseChatAttachmentsOptions {
  session: Pick<
    WorkspaceSessionController,
    'browser' | 'status' | 'needsRenewal' | 'tenantInactive' | 'setError' | 'startConnection'
  >;
  onRefreshData: () => Promise<void>;
  bridgeRef: RefObject<ChatAttachmentsBridge | null>;
}

export type ChatAttachmentsController = ReturnType<typeof useChatAttachments>;

export function useChatAttachments({ session, onRefreshData, bridgeRef }: UseChatAttachmentsOptions) {
  const { browser, status, needsRenewal, tenantInactive, setError, startConnection } = session;
  const connected = Boolean(status?.connected);
  const [draftAttachments, setDraftAttachmentsState] = useState<DraftAttachment[]>([]);
  const draftAttachmentsRef = useRef<DraftAttachment[]>(draftAttachments);
  const setDraftAttachments = useCallback<Dispatch<SetStateAction<DraftAttachment[]>>>(next => {
    const resolved = typeof next === 'function' ? next(draftAttachmentsRef.current) : next;
    draftAttachmentsRef.current = resolved;
    setDraftAttachmentsState(resolved);
  }, []);
  const [attachmentsAllowed, setAttachmentsAllowed] = useState(false);
  const [enablingAttachments, setEnablingAttachments] = useState(false);
  const [removingAttachment, setRemovingAttachment] = useState<string | null>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [shareBanner, setShareBanner] = useState('');

  useEffect(() => {
    const owner = browser.did;
    let live = true;
    setAttachmentsAllowed(false);
    if (owner && browser.phase === 'connected' && !needsRenewal && !tenantInactive) {
      void browserAttachments
        .authorized(owner)
        .then(allowed => {
          if (live && browserData.getSnapshot().did === owner) setAttachmentsAllowed(allowed);
        })
        .catch(() => {});
    }
    return () => {
      live = false;
    };
  }, [browser.did, browser.phase, browser.connection, browser.delegateDid, needsRenewal, tenantInactive]);

  const addFiles = useCallback(
    (files: File[]): boolean => {
      if (bridgeRef.current?.isBusy() || removingAttachment) {
        setError('Finish the current operation before adding files.');
        return false;
      }
      if (!files.length) return false;
      try {
        const current = draftAttachmentsRef.current;
        validateAttachmentBatch([...current.map(item => item.file), ...files]);
        const next: DraftAttachment[] = [
          ...current,
          ...files.map(file => ({
            uploadId: crypto.randomUUID(),
            file,
            status: 'ready' as const,
          })),
        ];
        draftAttachmentsRef.current = next;
        setDraftAttachmentsState(next);
        setError('');
        return true;
      } catch (err) {
        setError(errorText(err));
        return false;
      }
    },
    [bridgeRef, removingAttachment, setError],
  );

  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;

  // Consume incoming PWA Share Target payloads (from Service Worker IndexedDB or URL query params)
  // into the composer as a staged draft with 1-click Quick Capture — never silently sending.
  useEffect(() => {
    const url = new URL(window.location.href);
    const shareId = url.searchParams.get('share');
    const shareRetry = url.searchParams.get('share_retry');
    const urlShare = extractUrlShareParams(url.searchParams);
    if (!shareId && !shareRetry && !urlShare) return;
    for (const key of ['share', 'share_retry', 'share_title', 'share_text', 'share_url', 'title']) {
      url.searchParams.delete(key);
    }
    window.history.replaceState(null, '', url);
    if (shareRetry) {
      setShareBanner('Briand just finished installing offline support — share that item again to open it right here.');
      return;
    }
    if (shareId) {
      void consumePendingShare(shareId)
        .then(payload => {
          if (!payload) return;
          const formatted = formatSharedDraftText(payload);
          if (formatted) bridgeRef.current?.onAppendSharedText(formatted);
          if (payload.files.length) addFilesRef.current(payload.files);
          setShareBanner(
            payload.files.length
              ? `Shared ${payload.files.length === 1 ? payload.files[0]!.name : `${payload.files.length} files`} — click Quick capture or Send when ready.`
              : 'Shared note ready — press Send when ready.',
          );
        })
        .catch(() => {});
      return;
    }
    if (urlShare) {
      const formatted = formatSharedDraftText(urlShare);
      if (formatted) {
        bridgeRef.current?.onAppendSharedText(formatted);
        setShareBanner('Shared link ready — press Send when ready.');
      }
    }
  }, [bridgeRef]);

  const enableAttachments = useCallback(async () => {
    const owner = browserData.getSnapshot().did;
    if (!owner) {
      void startConnection();
      return;
    }
    if (bridgeRef.current?.isBusy() || enablingAttachments) return;
    setEnablingAttachments(true);
    setError('');
    try {
      await withApprovalReason(
        {
          purpose:
            'Attach files to your chats. Files are saved in your Enbox Node so Briand can read them in this chat.',
        },
        () => browserAttachments.ensureAccess(owner),
      );
      if (browserData.getSnapshot().did === owner) {
        setAttachmentsAllowed(true);
        void onRefreshData().catch(() => {});
      }
    } catch (err) {
      if (browserData.getSnapshot().did === owner) setError(errorText(err));
    } finally {
      if (browserData.getSnapshot().did === owner) setEnablingAttachments(false);
    }
  }, [bridgeRef, enablingAttachments, onRefreshData, setError, startConnection]);

  const removeAttachment = useCallback(
    async (uploadId: string) => {
      if (bridgeRef.current?.isBusy() || removingAttachment) return;
      const item = draftAttachmentsRef.current.find(file => file.uploadId === uploadId);
      if (!item) return;
      if (item.status === 'ready') {
        setDraftAttachments(previous => previous.filter(file => file.uploadId !== uploadId));
        return;
      }
      const owner = browserData.getSnapshot().did;
      if (!owner) return;
      setRemovingAttachment(uploadId);
      try {
        await browserAttachments.removeDraft(owner, uploadId);
        if (browserData.getSnapshot().did === owner) {
          setDraftAttachments(previous => previous.filter(file => file.uploadId !== uploadId));
        }
      } catch (err) {
        if (browserData.getSnapshot().did === owner) {
          setDraftAttachments(previous => applyAttachmentProgress(previous, { uploadId, error: errorText(err) }));
        }
      } finally {
        if (browserData.getSnapshot().did === owner) setRemovingAttachment(null);
      }
    },
    [bridgeRef, removingAttachment, setDraftAttachments],
  );

  const pasteFiles = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const files = [...event.clipboardData.items]
        .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
        .map(item => item.getAsFile())
        .filter((file): file is File => !!file);
      if (files.length) {
        event.preventDefault();
        addFiles(files);
      }
    },
    [addFiles],
  );

  const dragFiles = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (!connected) return;
      if (event.dataTransfer.types.includes('Files')) {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        setDraggingFiles(true);
      }
    },
    [connected],
  );

  const dropFiles = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (!connected) return;
      if (event.dataTransfer.types.includes('Files')) {
        event.preventDefault();
        setDraggingFiles(false);
        addFiles([...event.dataTransfer.files]);
      }
    },
    [addFiles, connected],
  );

  const dragLeaveFiles = useCallback((event: DragEvent<HTMLElement>) => {
    if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
      setDraggingFiles(false);
    }
  }, []);

  const resetForOwnerSwitch = useCallback(
    (hadPreviousOwner: boolean) => {
      if (hadPreviousOwner) setDraftAttachments([]);
      setAttachmentsAllowed(false);
      setEnablingAttachments(false);
      setRemovingAttachment(null);
      setDraggingFiles(false);
    },
    [setDraftAttachments],
  );

  const clearDraftAttachments = useCallback(() => {
    setDraftAttachments([]);
  }, [setDraftAttachments]);

  return {
    draftAttachments,
    setDraftAttachments,
    attachmentsAllowed,
    enablingAttachments,
    removingAttachment,
    draggingFiles,
    shareBanner,
    setShareBanner,
    addFiles,
    enableAttachments,
    removeAttachment,
    pasteFiles,
    dragFiles,
    dropFiles,
    dragLeaveFiles,
    resetForOwnerSwitch,
    clearDraftAttachments,
  };
}
