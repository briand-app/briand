import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, ArrowUp, AudioLines, Captions, Hand, Mic, MicOff, Square, Volume2, Waves, X } from 'lucide-react';
import { BriandMark } from '../shared/BriandMark';
import { errorText } from '../error-text';
import type { SpeechVoiceOption } from '../api';
import { VoiceCaptureError, type CapturedVoiceAudio } from '../voice-capture';
import {
  markdownToSpeechText,
  SpeechChunker,
  SpeechPlayer,
  splitSpeechChunks,
  ThinkingSoundCue,
  type SpeechChunkKind,
  type SpeechPlayerState,
} from '../voice-speech';
import { AckPhrasePicker, TurnAcknowledgementCoordinator } from '../voice-acknowledgement';
import { startVoiceMonitor, type VoiceMonitorController } from '../voice-vad';
import './voice-mode.css';

export type VoiceModePhase =
  'starting' | 'listening' | 'hearing' | 'transcribing' | 'thinking' | 'speaking' | 'paused' | 'waiting';

export interface VoiceTurnCallbacks {
  onDelta: (delta: string) => void;
  onAnswerReady?: (finalText: string) => void;
  onStatus: (label: string) => void;
  onDone: (finalText: string) => void;
  onWaiting: (kind: 'permission' | 'review' | 'configuration', detail?: string) => void;
  onError: (message: string) => void;
}

export interface VoiceModeOverlayProps {
  open: boolean;
  voices: readonly SpeechVoiceOption[];
  selectedVoice: string;
  onSelectVoice: (voiceId: string) => void;
  onTranscribe: (audio: CapturedVoiceAudio, signal: AbortSignal, options?: { replace?: boolean }) => Promise<string>;
  onSynthesize: (
    text: string,
    voice: string,
    signal: AbortSignal,
  ) => Promise<{ audio: ArrayBuffer; contentType: string }>;
  onRunTurn: (transcript: string, callbacks: VoiceTurnCallbacks) => Promise<void>;
  onStopTurn: () => Promise<void>;
  onClose: () => void;
}

export function VoiceModeButton({ disabled, onStart }: { disabled: boolean; onStart: () => void }) {
  return (
    <button
      type="button"
      className="voice-mode-trigger"
      aria-label="Start voice mode"
      title="Voice mode"
      disabled={disabled}
      onClick={onStart}
    >
      <AudioLines size={18} />
    </button>
  );
}

export function VoiceModeOverlay({
  open,
  voices,
  selectedVoice,
  onSelectVoice,
  onTranscribe,
  onSynthesize,
  onRunTurn,
  onStopTurn,
  onClose,
}: VoiceModeOverlayProps) {
  const [phase, setPhase] = useState<VoiceModePhase>('starting');
  const [statusLabel, setStatusLabel] = useState('Starting…');
  const [detailLabel, setDetailLabel] = useState('');
  const [muted, setMuted] = useState(false);
  const [handsFree, setHandsFree] = useState(true);
  const [showCaptions, setShowCaptions] = useState(true);
  const [userCaption, setUserCaption] = useState('');
  const [assistantCaption, setAssistantCaption] = useState('');
  const [notice, setNotice] = useState<{ text: string; tone: 'hint' | 'error' } | null>(null);
  const [waitingNotice, setWaitingNotice] = useState<{
    kind: 'permission' | 'review' | 'configuration';
    detail?: string;
  } | null>(null);

  const sheetRef = useRef<HTMLDivElement>(null);
  const captionsRef = useRef<HTMLDivElement>(null);
  const orbRef = useRef<HTMLDivElement>(null);
  const micLevelRef = useRef(0);
  const phaseRef = useRef<VoiceModePhase>('starting');
  const mutedRef = useRef(muted);
  const handsFreeRef = useRef(handsFree);
  const selectedVoiceRef = useRef(selectedVoice);
  const openRef = useRef(open);
  const turnTokenRef = useRef(0);
  const ttsFailedTokenRef = useRef(-1);
  const playbackFinishedTokenRef = useRef(-1);
  const turnActiveRef = useRef(false);
  const stopPromiseRef = useRef<Promise<void> | null>(null);
  const monitorBootSeqRef = useRef(0);
  const transcribeAbortRef = useRef<AbortController | null>(null);
  const monitorRef = useRef<VoiceMonitorController | null>(null);
  const playerRef = useRef<SpeechPlayer | null>(null);
  const thinkingCueRef = useRef<ThinkingSoundCue | null>(null);
  const ackCoordRef = useRef<TurnAcknowledgementCoordinator | null>(null);
  const ackPickerRef = useRef<AckPhrasePicker | null>(null);
  const ackAudioCacheRef = useRef(new Map<string, { audio: ArrayBuffer; contentType: string }>());
  const chunkerRef = useRef(new SpeechChunker());

  const onTranscribeRef = useRef(onTranscribe);
  const onSynthesizeRef = useRef(onSynthesize);
  const onRunTurnRef = useRef(onRunTurn);
  const onStopTurnRef = useRef(onStopTurn);
  const onCloseRef = useRef(onClose);

  mutedRef.current = muted;
  handsFreeRef.current = handsFree;
  selectedVoiceRef.current = selectedVoice;
  openRef.current = open;
  onTranscribeRef.current = onTranscribe;
  onSynthesizeRef.current = onSynthesize;
  onRunTurnRef.current = onRunTurn;
  onStopTurnRef.current = onStopTurn;
  onCloseRef.current = onClose;

  const updatePhase = useCallback((next: VoiceModePhase, label?: string, detail = '') => {
    phaseRef.current = next;
    setPhase(next);
    if (label !== undefined) setStatusLabel(label);
    setDetailLabel(detail);
    if (next === 'transcribing') {
      thinkingCueRef.current?.start(550);
    } else if (next === 'thinking') {
      // Delay the ambient chime slightly so a natural spoken acknowledgement can lead cleanly;
      // if no ack plays or after the ack finishes, the soft chime gently bridges remaining thinking time.
      thinkingCueRef.current?.start(1_150);
    } else {
      thinkingCueRef.current?.stop();
    }
  }, []);

  const resumeListening = useCallback(() => {
    if (!openRef.current) return;
    const monitor = monitorRef.current;
    if (!monitor) {
      updatePhase('paused', 'Microphone unavailable');
      return;
    }
    if (mutedRef.current) {
      monitor.setMode('paused');
      updatePhase('paused', 'Muted');
      return;
    }
    monitor.setMode('listening');
    updatePhase('listening', 'Listening…');
  }, [updatePhase]);

  const interruptAssistant = useCallback(() => {
    turnTokenRef.current++;
    transcribeAbortRef.current?.abort();
    transcribeAbortRef.current = null;
    ackCoordRef.current?.stop();
    chunkerRef.current.reset();
    thinkingCueRef.current?.stop();
    playerRef.current?.stop();
    if (turnActiveRef.current) {
      turnActiveRef.current = false;
      const stopping = onStopTurnRef
        .current()
        .catch(() => {})
        .finally(() => {
          if (stopPromiseRef.current === stopping) stopPromiseRef.current = null;
        });
      stopPromiseRef.current = stopping;
    }
    setWaitingNotice(null);
    resumeListening();
  }, [resumeListening]);

  const handleUtterance = useCallback(
    async (audio: CapturedVoiceAudio) => {
      if (!openRef.current) return;
      const token = ++turnTokenRef.current;
      setNotice(null);
      setWaitingNotice(null);
      monitorRef.current?.setMode('paused');

      let transcript = typeof audio.transcript === 'string' ? audio.transcript.trim() : '';
      if (!transcript) {
        updatePhase('transcribing', 'Transcribing…');

        const controller = new AbortController();
        transcribeAbortRef.current = controller;
        try {
          transcript = (await onTranscribeRef.current(audio, controller.signal, { replace: true })).trim();
        } catch (error) {
          if (controller.signal.aborted || token !== turnTokenRef.current) return;
          setNotice({ text: errorText(error), tone: 'error' });
          resumeListening();
          return;
        } finally {
          if (transcribeAbortRef.current === controller) transcribeAbortRef.current = null;
        }
      }

      if (!openRef.current || token !== turnTokenRef.current) return;
      if (!transcript) {
        setNotice({ text: 'Didn’t catch that — try speaking again.', tone: 'hint' });
        resumeListening();
        return;
      }

      // Wait briefly if a just-interrupted turn is still settling its abort cleanup
      if (stopPromiseRef.current) {
        await stopPromiseRef.current;
        if (!openRef.current || token !== turnTokenRef.current) return;
      }

      setUserCaption(transcript);
      setAssistantCaption('');
      chunkerRef.current.reset();
      turnActiveRef.current = true;
      updatePhase('thinking', 'Thinking…');

      let streamedText = '';
      let spokenAnyChunk = false;
      let answerSpoken = false;
      let settled = false;

      const ackCoord = ackCoordRef.current;
      ackCoord?.start(transcript);

      const enqueueChunks = (pieces: string[]) => {
        if (!pieces.length || token !== turnTokenRef.current || ttsFailedTokenRef.current === token) return;
        const player = playerRef.current;
        if (!player) return;
        // Drop any unplayed queued acknowledgements once real answer chunks begin arriving;
        // an already-playing short ack finishes gracefully while answer chunk #1 prefetches in parallel.
        ackCoord?.stop();
        player.dropPendingAcks();
        for (const piece of pieces) {
          spokenAnyChunk = true;
          player.enqueue(piece, 'answer');
        }
        if (phaseRef.current === 'thinking') {
          setDetailLabel('Preparing voice…');
        }
      };

      const startFinalSpeech = (finalText: string) => {
        if (answerSpoken || token !== turnTokenRef.current) return;
        answerSpoken = true;
        ackCoord?.stop();
        playerRef.current?.dropPendingAcks();
        setAssistantCaption(finalText);
        if (finalText.startsWith(streamedText)) {
          const tail = finalText.slice(streamedText.length);
          if (tail) enqueueChunks(chunkerRef.current.push(tail));
          enqueueChunks(chunkerRef.current.flush());
        } else if (!spokenAnyChunk && finalText.trim()) {
          chunkerRef.current.reset();
          enqueueChunks(splitSpeechChunks(finalText, 420));
        } else {
          enqueueChunks(chunkerRef.current.flush());
        }
        if (spokenAnyChunk && ttsFailedTokenRef.current !== token && playerRef.current) {
          playerRef.current.finishQueue();
        }
      };

      try {
        await onRunTurnRef.current(transcript, {
          onStatus: label => {
            if (token !== turnTokenRef.current) return;
            if (phaseRef.current === 'thinking' && !spokenAnyChunk) {
              setDetailLabel(label && label !== 'Thinking' && label !== 'Thinking…' ? label : '');
              ackCoord?.onStatus(label);
            }
          },
          onDelta: delta => {
            if (token !== turnTokenRef.current || !delta) return;
            streamedText += delta;
            setAssistantCaption(streamedText);
            enqueueChunks(chunkerRef.current.push(delta));
          },
          onAnswerReady: finalText => {
            if (token !== turnTokenRef.current) return;
            startFinalSpeech(finalText);
          },
          onDone: finalText => {
            if (token !== turnTokenRef.current) return;
            settled = true;
            turnActiveRef.current = false;
            startFinalSpeech(finalText);
            if (!spokenAnyChunk || ttsFailedTokenRef.current === token || playbackFinishedTokenRef.current === token) {
              resumeListening();
            }
          },
          onWaiting: (kind, detail) => {
            if (token !== turnTokenRef.current) return;
            settled = true;
            turnActiveRef.current = false;
            ackCoord?.stop();
            playerRef.current?.dropPendingAcks();
            setWaitingNotice({ kind, detail });
            const cue =
              kind === 'permission'
                ? 'I need your wallet permission on screen to continue.'
                : kind === 'review'
                  ? 'I put that on screen for you to review and confirm.'
                  : 'This step needs setup on screen first.';
            setAssistantCaption(prev => prev || cue);
            if (!spokenAnyChunk && playerRef.current) {
              enqueueChunks([cue]);
              playerRef.current.finishQueue();
            }
            monitorRef.current?.setMode('paused');
            updatePhase(
              'waiting',
              kind === 'permission'
                ? 'Wallet approval needed'
                : kind === 'review'
                  ? 'Waiting for review'
                  : 'Setup needed',
            );
          },
          onError: message => {
            if (token !== turnTokenRef.current) return;
            settled = true;
            turnActiveRef.current = false;
            ackCoord?.stop();
            playerRef.current?.stop();
            setNotice({ text: message, tone: 'error' });
            resumeListening();
          },
        });
        if (token === turnTokenRef.current && !settled) {
          turnActiveRef.current = false;
          ackCoord?.stop();
          if (!spokenAnyChunk || ttsFailedTokenRef.current === token) {
            resumeListening();
          } else {
            playerRef.current?.finishQueue();
          }
        }
      } catch (error) {
        if (token !== turnTokenRef.current) return;
        turnActiveRef.current = false;
        ackCoord?.stop();
        playerRef.current?.stop();
        setNotice({ text: errorText(error), tone: 'error' });
        resumeListening();
      }
    },
    [resumeListening, updatePhase],
  );

  const bootMonitor = useCallback(() => {
    if (!openRef.current) return;
    const bootSeq = ++monitorBootSeqRef.current;
    monitorRef.current?.dispose();
    monitorRef.current = null;
    updatePhase('starting', 'Starting…', 'Connecting microphone');

    void startVoiceMonitor({
      handsFree: handsFreeRef.current,
      muted: mutedRef.current,
      onLevel: level => {
        micLevelRef.current = level;
      },
      onSpeechStart: () => {
        if (!openRef.current || bootSeq !== monitorBootSeqRef.current || phaseRef.current !== 'listening') return;
        setNotice(prev => (prev?.tone === 'hint' ? null : prev));
        setUserCaption('');
        updatePhase('hearing', 'Hearing you…');
      },
      onSpeechDiscard: () => {
        if (
          !openRef.current ||
          bootSeq !== monitorBootSeqRef.current ||
          (phaseRef.current !== 'hearing' && phaseRef.current !== 'transcribing')
        )
          return;
        setUserCaption('');
        updatePhase('listening', 'Listening…');
      },
      transcribeStream: (audio, signal, opts) => onTranscribeRef.current(audio, signal, opts),
      onPartialTranscript: text => {
        if (!openRef.current || bootSeq !== monitorBootSeqRef.current) return;
        if (phaseRef.current === 'listening' || phaseRef.current === 'hearing') {
          setUserCaption(text);
        }
      },
      onFinalizing: () => {
        if (!openRef.current || bootSeq !== monitorBootSeqRef.current) return;
        if (phaseRef.current === 'listening' || phaseRef.current === 'hearing') {
          updatePhase('transcribing', 'Finishing transcript…');
        }
      },
      onUtterance: audio => {
        if (!openRef.current || bootSeq !== monitorBootSeqRef.current) return;
        void handleUtterance(audio);
      },
      onBargeIn: () => {
        if (!openRef.current || bootSeq !== monitorBootSeqRef.current) return;
        if (phaseRef.current === 'speaking') {
          interruptAssistant();
        }
      },
      onError: error => {
        if (!openRef.current || bootSeq !== monitorBootSeqRef.current) return;
        setNotice({
          text: error.message,
          tone: error.code === 'empty-audio' ? 'hint' : 'error',
        });
        if (error.code === 'empty-audio' && (phaseRef.current === 'listening' || phaseRef.current === 'hearing')) {
          resumeListening();
        } else {
          updatePhase('paused', 'Paused');
        }
      },
      onTrackEnded: () => {
        if (!openRef.current || bootSeq !== monitorBootSeqRef.current) return;
        monitorRef.current?.dispose();
        monitorRef.current = null;
        setNotice({
          text: 'Microphone disconnected. Check your audio input and tap the mic to reconnect.',
          tone: 'error',
        });
        updatePhase('paused', 'Microphone disconnected');
      },
    }).then(
      monitor => {
        if (!openRef.current || bootSeq !== monitorBootSeqRef.current) {
          monitor.dispose();
          return;
        }
        monitorRef.current = monitor;
        if (mutedRef.current) {
          monitor.setMode('paused');
          updatePhase('paused', 'Muted');
        } else {
          monitor.setMode('listening');
          updatePhase('listening', 'Listening…');
        }
      },
      error => {
        if (!openRef.current || bootSeq !== monitorBootSeqRef.current) return;
        const msg = error instanceof VoiceCaptureError ? error.message : errorText(error);
        setNotice({ text: msg, tone: 'error' });
        updatePhase('paused', 'Microphone unavailable');
      },
    );
  }, [handleUtterance, interruptAssistant, resumeListening, updatePhase]);

  // Session lifecycle: create SpeechPlayer, start VAD monitor, cleanup on close/unmount
  useEffect(() => {
    if (!open) return;

    let cancelled = false;
    setNotice(null);
    setWaitingNotice(null);
    setUserCaption('');
    setAssistantCaption('');

    const ackCache = ackAudioCacheRef.current;
    const player = new SpeechPlayer({
      synthesize: async (text, signal, kind: SpeechChunkKind) => {
        const voiceId = selectedVoiceRef.current;
        if (kind === 'ack') {
          const cacheKey = `${voiceId}:${text}`;
          const cached = ackCache.get(cacheKey);
          if (cached) {
            return { audio: cached.audio.slice(0), contentType: cached.contentType };
          }
          const synthesized = await onSynthesizeRef.current(text, voiceId, signal);
          if (!signal.aborted && ackCache.size < 24) {
            ackCache.set(cacheKey, {
              audio: synthesized.audio.slice(0),
              contentType: synthesized.contentType,
            });
          }
          return synthesized;
        }
        return onSynthesizeRef.current(text, voiceId, signal);
      },
      onStateChange: (state: SpeechPlayerState, kind: SpeechChunkKind) => {
        if (cancelled) return;
        if (kind === 'ack') {
          if (state === 'speaking') {
            // Pause ambient thinking chimes while Briand gives his brief spoken acknowledgement
            thinkingCueRef.current?.stop();
          } else if (state === 'idle' && phaseRef.current === 'thinking') {
            // Gently bring back the soft thinking chime if Briand is still working after his spoken nod
            thinkingCueRef.current?.start(450);
          }
          return;
        }
        if (state === 'speaking' && phaseRef.current !== 'waiting') {
          updatePhase('speaking', 'Speaking…');
          monitorRef.current?.setMode('barge-in');
        }
      },
      onComplete: () => {
        if (cancelled) return;
        playbackFinishedTokenRef.current = turnTokenRef.current;
        if (!turnActiveRef.current && (phaseRef.current === 'speaking' || phaseRef.current === 'thinking')) {
          resumeListening();
        } else if (turnActiveRef.current && phaseRef.current === 'speaking') {
          // Speech finished before post-inference DWN persistence settled; stop barge-in so
          // the user doesn't accidentally cancel a completed reply during final save.
          monitorRef.current?.setMode('paused');
        }
      },
      onError: (error, kind: SpeechChunkKind) => {
        if (cancelled) return;
        // Ephemeral acknowledgement synthesis errors never interrupt the real turn
        if (kind === 'ack') return;
        ttsFailedTokenRef.current = turnTokenRef.current;
        setNotice({ text: errorText(error), tone: 'error' });
        if (!turnActiveRef.current && (phaseRef.current === 'speaking' || phaseRef.current === 'thinking')) {
          resumeListening();
        } else if (turnActiveRef.current && phaseRef.current === 'speaking') {
          monitorRef.current?.setMode('paused');
          updatePhase('thinking', 'Thinking…', 'Finishing response…');
        }
      },
    });
    player.unlock();
    playerRef.current = player;
    const thinkingCue = new ThinkingSoundCue(() => player.getAudioContext());
    thinkingCueRef.current = thinkingCue;
    const picker = ackPickerRef.current ?? new AckPhrasePicker();
    ackPickerRef.current = picker;
    const ackCoord = new TurnAcknowledgementCoordinator({
      picker,
      onSpeak: phrase => {
        if (cancelled || phaseRef.current !== 'thinking') return;
        setDetailLabel(phrase);
        player.enqueue(phrase, 'ack');
      },
    });
    ackCoordRef.current = ackCoord;

    bootMonitor();

    const teardown = () => {
      monitorBootSeqRef.current++;
      turnTokenRef.current++;
      ackCoord.stop();
      if (ackCoordRef.current === ackCoord) ackCoordRef.current = null;
      ackCache.clear();
      thinkingCue.stop();
      if (thinkingCueRef.current === thinkingCue) thinkingCueRef.current = null;
      transcribeAbortRef.current?.abort();
      transcribeAbortRef.current = null;
      chunkerRef.current.reset();
      monitorRef.current?.dispose();
      monitorRef.current = null;
      player.dispose();
      if (playerRef.current === player) playerRef.current = null;
      if (turnActiveRef.current) {
        turnActiveRef.current = false;
        void onStopTurnRef.current().catch(() => {});
      }
    };

    const onPageHide = () => {
      teardown();
      onCloseRef.current();
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      cancelled = true;
      window.removeEventListener('pagehide', onPageHide);
      teardown();
    };
  }, [open, bootMonitor, resumeListening, updatePhase]);

  // Smooth 60fps CSS-variable audio halo animation without React re-renders
  useEffect(() => {
    if (!open) return;
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let rafId = 0;
    let smoothed = 0;
    const tick = (now: number) => {
      let target = 0;
      if (!reducedMotion) {
        if (phaseRef.current === 'speaking') {
          const outLevel = playerRef.current?.getOutputLevel() ?? 0;
          // Gentle organic pulse when HTMLAudioElement fallback is active or between chunks
          target = outLevel > 0.02 ? outLevel : 0.18 + Math.sin(now * 0.008) * 0.08;
        } else if (phaseRef.current === 'thinking' && playerRef.current?.getState() === 'speaking') {
          // Subtle voice-synced ripple while Briand speaks a brief acknowledgement
          const outLevel = playerRef.current.getOutputLevel();
          target = outLevel > 0.02 ? outLevel * 0.85 : 0.14 + Math.sin(now * 0.008) * 0.05;
        } else if (phaseRef.current === 'listening' || phaseRef.current === 'hearing') {
          target = micLevelRef.current;
        }
      }
      smoothed = smoothed * 0.72 + target * 0.28;
      if (orbRef.current) {
        orbRef.current.style.setProperty('--voice-level', smoothed.toFixed(3));
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [open]);

  // Auto-dismiss transient hint pills so the stage stays calm
  useEffect(() => {
    if (!notice || notice.tone !== 'hint') return;
    const timer = window.setTimeout(() => {
      setNotice(prev => (prev === notice ? null : prev));
    }, 3200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Initial focus inside dialog and focus restoration on close
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    sheetRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) {
        previous.focus();
      }
    };
  }, [open]);

  // Keep streaming captions scrolled to latest text
  useEffect(() => {
    if (!open || !showCaptions) return;
    const el = captionsRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [open, showCaptions, userCaption, assistantCaption]);

  // Escape exits Voice Mode cleanly
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    mutedRef.current = next;
    monitorRef.current?.setMuted(next);
    if (next && (phaseRef.current === 'listening' || phaseRef.current === 'hearing')) {
      updatePhase('paused', 'Muted');
    } else if (!next && phaseRef.current === 'paused') {
      resumeListening();
    }
  };

  const toggleHandsFree = () => {
    const next = !handsFree;
    setHandsFree(next);
    handsFreeRef.current = next;
    monitorRef.current?.setHandsFree(next);
  };

  const handleVoiceSelect = (voiceId: string) => {
    onSelectVoice(voiceId);
    const chosen = voices.find(v => v.id === voiceId);
    if (chosen) {
      setNotice({
        text: `Voice: ${chosen.label}${chosen.tone ? ` · ${chosen.tone}` : ''}`,
        tone: 'hint',
      });
    }
  };

  const handlePrimaryAction = () => {
    playerRef.current?.unlock();
    monitorRef.current?.resumeMeter();
    if (phase === 'listening' || phase === 'hearing') {
      void monitorRef.current?.commitNow();
      return;
    }
    if (phase === 'speaking' || phase === 'thinking' || phase === 'transcribing') {
      interruptAssistant();
      return;
    }
    if (muted) {
      setMuted(false);
      mutedRef.current = false;
      monitorRef.current?.setMuted(false);
    }
    setWaitingNotice(null);
    setNotice(null);
    if (!monitorRef.current) {
      bootMonitor();
      return;
    }
    resumeListening();
  };

  const handleDialogKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
      return;
    }
    const targetTag = (event.target as HTMLElement | null)?.tagName;
    if (
      event.key === ' ' &&
      targetTag !== 'BUTTON' &&
      targetTag !== 'SELECT' &&
      targetTag !== 'INPUT' &&
      targetTag !== 'TEXTAREA' &&
      targetTag !== 'A'
    ) {
      event.preventDefault();
      handlePrimaryAction();
      return;
    }
    if (
      (event.key === 'm' || event.key === 'M') &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      targetTag !== 'SELECT' &&
      targetTag !== 'INPUT' &&
      targetTag !== 'TEXTAREA'
    ) {
      event.preventDefault();
      toggleMute();
      return;
    }
    if (event.key !== 'Tab') return;
    const controls = [
      ...event.currentTarget.querySelectorAll<HTMLElement>(
        'button:enabled, input:enabled, textarea:enabled, select:enabled, a[href]',
      ),
    ].filter(control => control.getClientRects().length > 0);
    if (!controls.length) {
      event.preventDefault();
      return;
    }
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === sheetRef.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  if (!open) return null;

  const isListening = phase === 'listening' || phase === 'hearing';
  const isBusy = phase === 'transcribing' || phase === 'thinking';
  const isSpeaking = phase === 'speaking';
  const spokenAssistantCaption = assistantCaption
    ? markdownToSpeechText(assistantCaption, { fallbackForCodeOnly: false })
    : '';

  const hintText = isListening
    ? handsFree
      ? 'Just speak — Briand answers when you pause.'
      : 'Speak, then tap Send when you’re done.'
    : isSpeaking
      ? handsFree
        ? 'Speak or tap Briand to interrupt.'
        : 'Tap Briand or Stop to interrupt.'
      : isBusy
        ? 'Tap to cancel.'
        : phase === 'waiting'
          ? 'Open chat to confirm this step.'
          : muted
            ? 'Unmute or tap Briand to resume.'
            : 'Tap Briand to reconnect.';

  const primaryLabel = isListening
    ? 'Send spoken turn'
    : isSpeaking || isBusy
      ? 'Interrupt Briand'
      : 'Resume listening';

  const orbActionLabel = isListening
    ? 'Tap Briand to send now'
    : isSpeaking || isBusy
      ? 'Tap Briand to interrupt'
      : 'Tap Briand to resume';

  const primaryToneClass =
    phase === 'listening' && handsFree ? 'is-passive' : phase === 'paused' && muted ? 'is-muted-resume' : '';

  return (
    <div className="voice-mode-backdrop" role="dialog" aria-modal="true" aria-label="Briand voice mode">
      <div
        ref={sheetRef}
        tabIndex={-1}
        className={`voice-mode-sheet phase-${phase}${muted ? ' is-muted' : ''}`}
        onKeyDown={handleDialogKeyDown}
      >
        <header className="voice-mode-header">
          <div className="voice-mode-header-left">
            {voices.length > 0 && (
              <label className="voice-picker-pill">
                <Volume2 size={14} aria-hidden="true" />
                <span className="sr-only">Briand voice</span>
                <select
                  aria-label="Briand voice"
                  value={selectedVoice || voices[0]?.id || ''}
                  onChange={e => handleVoiceSelect(e.target.value)}
                >
                  {voices.map(v => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                      {v.accent ? ` · ${v.accent}` : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <div className="voice-mode-header-right">
            <button
              type="button"
              className={`voice-mode-chip${handsFree ? ' is-active' : ''}`}
              aria-label={
                handsFree ? 'Hands-free mode (switch to tap to send)' : 'Tap-to-send mode (switch to hands-free)'
              }
              aria-pressed={handsFree}
              title={handsFree ? 'Hands-free listening · click for tap-to-send' : 'Tap-to-send · click for hands-free'}
              onClick={toggleHandsFree}
            >
              {handsFree ? <Waves size={14} aria-hidden="true" /> : <Hand size={14} aria-hidden="true" />}
              <span className="voice-mode-chip-full">{handsFree ? 'Hands-free' : 'Tap to send'}</span>
              <span className="voice-mode-chip-short" aria-hidden="true">
                {handsFree ? 'Auto' : 'Manual'}
              </span>
            </button>
            <button
              type="button"
              className={`icon-button voice-mode-icon-btn${showCaptions ? ' is-active' : ''}`}
              aria-label={showCaptions ? 'Hide captions' : 'Show captions'}
              aria-pressed={showCaptions}
              title={showCaptions ? 'Hide captions' : 'Show captions'}
              onClick={() => setShowCaptions(v => !v)}
            >
              <Captions size={17} />
            </button>
          </div>
        </header>

        <div className="voice-mode-stage">
          <div ref={orbRef} className={`voice-orb phase-${phase}${muted ? ' is-muted' : ''}`}>
            <span className="voice-orb-breathe" aria-hidden="true">
              <span className="voice-orb-halo outer" />
              <span className="voice-orb-halo inner" />
              <span className="voice-orb-aurora" />
            </span>
            <button type="button" className="voice-orb-core" aria-label={orbActionLabel} onClick={handlePrimaryAction}>
              <BriandMark
                size={94}
                className={phase !== 'paused' ? 'lively' : ''}
                mood={isSpeaking ? 'happy' : phase === 'paused' ? 'sleepy' : 'bright'}
                thinking={isBusy || phase === 'starting'}
              />
            </button>
          </div>

          <div className="voice-mode-status" role="status" aria-live="polite">
            <h2>{statusLabel}</h2>
            {detailLabel ? (
              <p className="voice-mode-detail">
                <span className="voice-mode-detail-dot" aria-hidden="true" />
                {detailLabel}
              </p>
            ) : (
              <p>{hintText}</p>
            )}
          </div>

          {waitingNotice && (
            <div className="voice-mode-callout" role="status">
              <span>
                {waitingNotice.detail ||
                  (waitingNotice.kind === 'permission'
                    ? 'Briand needs wallet access in chat to continue.'
                    : 'Briand prepared items in chat for your confirmation.')}
              </span>
              <button type="button" className="button primary small" onClick={onClose}>
                Review in chat <ArrowRight size={14} />
              </button>
            </div>
          )}

          {notice && (
            <div
              className={`voice-mode-notice${notice.tone === 'hint' ? ' is-hint' : ' is-error'}`}
              role={notice.tone === 'hint' ? 'status' : 'alert'}
            >
              <span>{notice.text}</span>
              <button type="button" className="icon-button" aria-label="Dismiss notice" onClick={() => setNotice(null)}>
                <X size={14} />
              </button>
            </div>
          )}

          {showCaptions && (
            <div
              ref={captionsRef}
              className={`voice-mode-captions${userCaption || spokenAssistantCaption ? ' has-text' : ''}`}
            >
              {userCaption && <p className="voice-caption-user">{userCaption}</p>}
              {spokenAssistantCaption && <p className="voice-caption-assistant">{spokenAssistantCaption}</p>}
            </div>
          )}
        </div>

        <footer className="voice-mode-controls">
          <button
            type="button"
            className={`voice-ctl-secondary${muted ? ' is-muted' : ''}`}
            aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
            aria-pressed={muted}
            title={muted ? 'Unmute (M)' : 'Mute (M)'}
            onClick={toggleMute}
          >
            {muted ? <MicOff size={20} /> : <Mic size={20} />}
          </button>

          <button
            type="button"
            className={`voice-ctl-primary phase-${phase} ${primaryToneClass}`}
            aria-label={primaryLabel}
            title={primaryLabel}
            onClick={handlePrimaryAction}
          >
            {isListening ? (
              <ArrowUp size={23} />
            ) : isSpeaking || isBusy ? (
              <Square size={17} fill="currentColor" />
            ) : (
              <Mic size={23} />
            )}
          </button>

          <button
            type="button"
            className="voice-ctl-end"
            aria-label="End voice session"
            title="Back to chat (Esc)"
            onClick={onClose}
          >
            <X size={20} />
          </button>
        </footer>
      </div>
    </div>
  );
}
