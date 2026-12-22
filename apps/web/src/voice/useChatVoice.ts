import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ApiError, clearInferenceSessionToken, synthesizeSpeech, transcribeSpeech } from '../api';
import { browserBackground } from '../background-client';
import type { ChatSendFn } from '../chat/types';
import type { ChatTurnController } from '../chat/useChatTurn';
import { browserData } from '../enbox-client';
import { errorText } from '../error-text';
import { ensureInferenceSession, retrySignInNow } from '../inference-auth';
import type { WorkspaceSessionController } from '../shell/useWorkspaceSession';
import type { CapturedVoiceAudio } from '../voice-capture';
import { useVoiceDictation } from './VoiceDictation';
import {
  getStoredVoiceId,
  primeSpeechAudio,
  setStoredVoiceId,
  SpeechPlayer,
  type SpeechPlayerState,
  splitSpeechChunks,
  subscribeVoicePreference,
} from '../voice-speech';

interface SavedSelection {
  start: number;
  end: number;
  baseDraft: string;
}

function composeDictatedDraft(saved: SavedSelection | null, fallbackDraft: string, spokenText: string) {
  const base = saved?.baseDraft ?? fallbackDraft;
  const start = Math.max(0, Math.min(base.length, saved?.start ?? base.length));
  const end = Math.max(start, Math.min(base.length, saved?.end ?? start));
  const before = base.slice(0, start);
  const after = base.slice(end);
  const leadingSpace = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  const trailingSpace = after.length > 0 && !/^\s/.test(after) ? ' ' : '';
  const combined = `${before}${leadingSpace}${spokenText}${trailingSpace}${after}`.slice(0, 24_000);
  const caret = Math.min(combined.length, before.length + leadingSpace.length + spokenText.length);
  return { combined, caret };
}

async function runAuthenticatedVoiceRequest<T>(
  missingWalletMessage: string,
  signal: AbortSignal,
  request: () => Promise<T>,
): Promise<T> {
  const owner = browserData.getSnapshot().did;
  if (!owner) throw new Error(missingWalletMessage);
  const enbox = await browserData.localAccess(owner);
  retrySignInNow();
  await ensureInferenceSession(enbox);
  if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
  try {
    return await request();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401 && !signal.aborted) {
      clearInferenceSessionToken();
      retrySignInNow();
      await ensureInferenceSession(enbox);
      if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      return await request();
    }
    throw err;
  }
}

export interface UseChatVoiceOptions {
  session: Pick<WorkspaceSessionController, 'dataConnected' | 'status' | 'setError'>;
  chat: Pick<
    ChatTurnController,
    | 'loadingChat'
    | 'busy'
    | 'editingMessageId'
    | 'composerRef'
    | 'draftRef'
    | 'draftFromDictationRef'
    | 'setDraft'
    | 'send'
  >;
  hasDraftAttachments: boolean;
}

export function useChatVoice({ session, chat, hasDraftAttachments }: UseChatVoiceOptions) {
  const { dataConnected, status, setError } = session;
  const { loadingChat, busy, editingMessageId, composerRef, draftRef, draftFromDictationRef, setDraft, send } = chat;
  const composerSelectionRef = useRef<SavedSelection | null>(null);
  const sendRef = useRef<ChatSendFn>(send);
  sendRef.current = send;

  const preferredVoiceId = useSyncExternalStore(subscribeVoicePreference, getStoredVoiceId, () => '');
  const activeTtsVoice = useMemo(() => {
    const available = status?.ttsVoices ?? [];
    if (preferredVoiceId && (!available.length || available.some(v => v.id === preferredVoiceId))) {
      return preferredVoiceId;
    }
    return status?.ttsDefaultVoice || available[0]?.id || '';
  }, [preferredVoiceId, status?.ttsDefaultVoice, status?.ttsVoices]);
  const activeTtsVoiceRef = useRef(activeTtsVoice);
  activeTtsVoiceRef.current = activeTtsVoice;

  const [voiceModeOpen, setVoiceModeOpen] = useState(false);
  const voiceModeOpenRef = useRef(voiceModeOpen);
  voiceModeOpenRef.current = voiceModeOpen;
  const [readingMessageId, setReadingMessageId] = useState<string | null>(null);
  const [readingState, setReadingState] = useState<SpeechPlayerState>('idle');
  const readAloudPlayerRef = useRef<SpeechPlayer | null>(null);

  const stopReadAloud = useCallback(() => {
    readAloudPlayerRef.current?.stop();
    setReadingMessageId(null);
    setReadingState('idle');
  }, []);

  const stopReadAloudRef = useRef(stopReadAloud);
  stopReadAloudRef.current = stopReadAloud;

  const handleVoiceBeforeStart = useCallback(() => {
    stopReadAloudRef.current();
    const el = composerRef.current;
    const currentText = draftRef.current;
    if (!el) {
      composerSelectionRef.current = { start: currentText.length, end: currentText.length, baseDraft: currentText };
      return;
    }
    const isFocused = document.activeElement === el;
    const start = el.selectionStart ?? currentText.length;
    const end = el.selectionEnd ?? currentText.length;
    if (!isFocused && start === 0 && end === 0 && currentText.length > 0) {
      composerSelectionRef.current = { start: currentText.length, end: currentText.length, baseDraft: currentText };
    } else {
      composerSelectionRef.current = { start, end, baseDraft: currentText };
    }
  }, [composerRef, draftRef]);

  const handleVoiceTranscribe = useCallback(
    (audio: CapturedVoiceAudio, signal: AbortSignal, options?: { replace?: boolean }) =>
      runAuthenticatedVoiceRequest('Connect your wallet before using voice dictation.', signal, async () => {
        const result = await transcribeSpeech({ audio: audio.audio, format: audio.format }, signal, options);
        return result.text;
      }),
    [],
  );

  const handleVoicePartialTranscript = useCallback(
    (partialText: string) => {
      const { combined } = composeDictatedDraft(composerSelectionRef.current, draftRef.current, partialText);
      setDraft(combined);
    },
    [draftRef, setDraft],
  );

  const handleVoiceCancelTranscript = useCallback(() => {
    const saved = composerSelectionRef.current;
    composerSelectionRef.current = null;
    if (saved) setDraft(saved.baseDraft);
  }, [setDraft]);

  const handleVoiceTranscript = useCallback(
    (spokenText: string) => {
      const saved = composerSelectionRef.current;
      composerSelectionRef.current = null;
      const { combined, caret } = composeDictatedDraft(saved, draftRef.current, spokenText);
      draftFromDictationRef.current = true;
      setDraft(combined);
      requestAnimationFrame(() => {
        const el = composerRef.current;
        if (el && !el.disabled) {
          el.focus();
          try {
            el.setSelectionRange(caret, caret);
          } catch {}
        }
      });
    },
    [composerRef, draftFromDictationRef, draftRef, setDraft],
  );

  const handleVoiceAutoSubmit = useCallback(
    (spokenText: string) => {
      const saved = composerSelectionRef.current;
      composerSelectionRef.current = null;
      const { combined } = composeDictatedDraft(saved, draftRef.current, spokenText);
      setDraft(combined);
      if (combined.trim()) {
        void sendRef.current(undefined, combined, undefined, undefined, { fromDictation: true });
      }
    },
    [draftRef, setDraft],
  );

  const voice = useVoiceDictation({
    enabled: dataConnected && status?.speechReady === true,
    disabled: loadingChat || (busy && hasDraftAttachments),
    onBeforeStart: handleVoiceBeforeStart,
    onTranscribe: handleVoiceTranscribe,
    onPartialTranscript: handleVoicePartialTranscript,
    onTranscript: handleVoiceTranscript,
    onAutoSubmit: handleVoiceAutoSubmit,
    onCancelTranscript: handleVoiceCancelTranscript,
  });
  const voiceCancelRef = useRef(voice.cancel);
  voiceCancelRef.current = voice.cancel;

  const handleVoiceSynthesize = useCallback(
    (spokenText: string, voiceId: string, signal: AbortSignal) =>
      runAuthenticatedVoiceRequest('Connect your wallet before using voice playback.', signal, () =>
        synthesizeSpeech({ text: spokenText, ...(voiceId ? { voice: voiceId } : {}) }, signal),
      ),
    [],
  );

  useEffect(() => {
    return () => {
      readAloudPlayerRef.current?.dispose();
      readAloudPlayerRef.current = null;
    };
  }, []);

  // Escape stops Read Aloud when no modal, dictation, or inline editor is open.
  useEffect(() => {
    if (readingState === 'idle') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (voiceModeOpenRef.current || voice.phase !== 'idle' || editingMessageId) return;
      if (document.querySelector('[aria-modal="true"], dialog[open]')) return;
      event.preventDefault();
      stopReadAloudRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingMessageId, readingState, voice.phase]);

  const toggleReadAloud = useCallback(
    (messageId: string, content: string) => {
      if (readingMessageId === messageId && readingState !== 'idle') {
        stopReadAloud();
        return;
      }
      const chunks = splitSpeechChunks(content);
      if (!chunks.length) return;
      if (!readAloudPlayerRef.current) {
        readAloudPlayerRef.current = new SpeechPlayer({
          synthesize: (chunk, signal) => handleVoiceSynthesize(chunk, activeTtsVoiceRef.current, signal),
          onStateChange: state => {
            setReadingState(state);
            if (state === 'idle') setReadingMessageId(null);
          },
          onError: err => {
            setReadingMessageId(null);
            setReadingState('idle');
            setError(errorText(err));
          },
        });
      } else {
        readAloudPlayerRef.current.stop();
      }
      readAloudPlayerRef.current.unlock();
      setReadingMessageId(messageId);
      setReadingState('buffering');
      for (const chunk of chunks) readAloudPlayerRef.current.enqueue(chunk);
      readAloudPlayerRef.current.finishQueue();
    },
    [handleVoiceSynthesize, readingMessageId, readingState, setError, stopReadAloud],
  );

  const openVoiceMode = useCallback(() => {
    if (voice.phase !== 'idle') voice.cancel();
    stopReadAloud();
    primeSpeechAudio();
    // Pre-warm workspace readiness while the user speaks their first turn
    void browserBackground.ensureReady().catch(() => {});
    setVoiceModeOpen(true);
  }, [stopReadAloud, voice]);

  const previewTtsVoice = useCallback(
    (voiceId: string, signal: AbortSignal) => {
      stopReadAloudRef.current();
      return handleVoiceSynthesize('Hi, I’m Briand — ready whenever you want to talk.', voiceId, signal);
    },
    [handleVoiceSynthesize],
  );

  const resetVoice = useCallback(() => {
    voiceCancelRef.current();
    stopReadAloudRef.current();
    setVoiceModeOpen(false);
  }, []);

  return {
    voice,
    activeTtsVoice,
    selectTtsVoice: setStoredVoiceId,
    voiceModeOpen,
    setVoiceModeOpen,
    readingMessageId,
    readingState,
    handleVoiceTranscribe,
    handleVoiceSynthesize,
    stopReadAloud,
    toggleReadAloud,
    openVoiceMode,
    previewTtsVoice,
    resetVoice,
  };
}
