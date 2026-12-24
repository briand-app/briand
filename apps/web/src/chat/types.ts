import type { FormEvent } from 'react';
import type { AttachmentRef } from '@briand/shared/attachments';
import type { Message } from '../api';
import type { PendingAttachment } from '../attachment-store';

/** Staged composer attachment tracked while uploading to the DWN. */
export interface DraftAttachment extends PendingAttachment {
  status: 'ready' | 'saving' | 'saved' | 'error';
  error?: string;
}

/** Draft passed from a receipt app-idea chip into `CollectionApp` / `AppCreator`. */
export interface AppDraft {
  modules: readonly string[];
  writeModules?: readonly string[];
  appId?: string;
  initialRequest?: string;
  appName?: string;
  publishedUrl?: string;
  dataSources?: ReadonlyArray<{ id: string; label: string; url: string }>;
}

/** Pending app idea selected from an inline save receipt in chat. */
export interface PendingAppIdea {
  messageId: string;
  draft: AppDraft;
}

/** State retained when a chat turn is stopped by the user or fails before completing. */
export interface FailedTurnState {
  text: string;
  messageId?: string;
  logicalId?: string;
  jobId?: string;
  createdAt: string;
  conversationId: string | null;
  reason: 'stopped' | 'failed';
  error?: string;
  errorCode?: string;
  attachments?: Message['attachments'];
  hasDraftAttachments?: boolean;
}

/** Callbacks wired from Voice Mode into the chat turn runner. */
export interface VoiceTurnCallbacks {
  onStatus: (status: string) => void;
  onDelta: (text: string) => void;
  onAnswerReady?: (fullText: string) => void;
  onDone: (fullText: string) => void;
  onWaiting: (kind: 'permission' | 'review' | 'configuration', detail?: string) => void;
  onError: (message: string) => void;
}

/** Extra flags accepted by the chat turn `send` function. */
export interface ChatSendOptions {
  fromDictation?: boolean;
  quickCapture?: boolean;
  retryDraftAttachments?: boolean;
}

/** Signature of the chat turn sender shared by composer, voice dictation, and voice mode. */
export type ChatSendFn = (
  event?: FormEvent,
  customMessage?: string,
  preservedAttachments?: AttachmentRef[],
  voiceHooks?: VoiceTurnCallbacks & { voiceMode?: boolean },
  options?: ChatSendOptions,
) => Promise<void>;
