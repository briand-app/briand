import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, LoaderCircle, Mic, X } from 'lucide-react';
import {
  isVoiceCaptureSupported,
  MAX_VOICE_DURATION_MS,
  startVoiceCapture,
  VoiceCaptureError,
  type VoiceCaptureSession,
} from '../voice-capture';
import { LiveSpeechTranscriber, type StreamTranscribeFn } from '../voice-pcm-stream';
import { errorText } from '../error-text';
import './voice-dictation.css';

export type VoiceDictationPhase = 'idle' | 'starting' | 'recording' | 'transcribing';

export interface VoiceDictationProps {
  enabled: boolean;
  disabled: boolean;
  onTranscribe: StreamTranscribeFn;
  onPartialTranscript?: (text: string) => void;
  onTranscript: (text: string) => void;
  onAutoSubmit?: (text: string) => void;
  onCancelTranscript?: () => void;
  onBeforeStart?: () => void;
}

function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/** ChatGPT-style scrolling vertical bar/dot live waveform rendered on canvas. */
function VoiceWaveform({ levelRef, active }: { levelRef: React.MutableRefObject<number>; active: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const readColors = () => {
      const style = getComputedStyle(canvas);
      const barColor = style.color;
      const dotColor = style.getPropertyValue('--voice-dot-color').trim() || barColor;
      return { barColor, dotColor };
    };
    let colors = readColors();
    const themeObserver =
      typeof MutationObserver !== 'undefined' && typeof document !== 'undefined'
        ? new MutationObserver(() => {
            colors = readColors();
          })
        : null;
    themeObserver?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    const history: number[] = [];
    let rafId = 0;
    let lastSampleAt = 0;

    const draw = (now: number) => {
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(60, Math.floor(rect.width));
      const height = Math.max(24, Math.floor(rect.height));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
      }

      const stepPx = 4;
      const barWidth = 2;
      const slots = Math.max(8, Math.floor(width / stepPx));

      if (active && (lastSampleAt === 0 || now - lastSampleAt >= 55)) {
        lastSampleAt = now;
        const level = reducedMotion ? 0.25 : levelRef.current;
        history.push(level);
        if (history.length > slots) history.splice(0, history.length - slots);
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      const { barColor, dotColor } = colors;
      const midY = height / 2;
      const maxBarH = height - 6;

      for (let i = 0; i < slots; i++) {
        const x = i * stepPx + 1;
        const historyIndex = i - (slots - history.length);
        if (historyIndex < 0) {
          // ChatGPT signature faint dotted baseline ahead of the live trace.
          ctx.fillStyle = dotColor;
          ctx.beginPath();
          ctx.arc(x + barWidth / 2, midY, 1, 0, Math.PI * 2);
          ctx.fill();
        } else {
          const sample = history[historyIndex];
          const barH = Math.max(3, Math.round(3 + sample * (maxBarH - 3)));
          const y = midY - barH / 2;
          ctx.fillStyle = barColor;
          ctx.beginPath();
          if (typeof ctx.roundRect === 'function') {
            ctx.roundRect(x, y, barWidth, barH, 1);
          } else {
            ctx.rect(x, y, barWidth, barH);
          }
          ctx.fill();
        }
      }

      ctx.restore();
      if (active) rafId = requestAnimationFrame(draw);
    };

    rafId = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(rafId);
      themeObserver?.disconnect();
    };
  }, [active, levelRef]);

  return <canvas ref={canvasRef} className="voice-waveform" aria-hidden="true" />;
}

export function useVoiceDictation({
  enabled,
  disabled,
  onTranscribe,
  onPartialTranscript,
  onTranscript,
  onAutoSubmit,
  onCancelTranscript,
  onBeforeStart,
}: VoiceDictationProps) {
  const [phase, setPhase] = useState<VoiceDictationPhase>('idle');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [notice, setNotice] = useState('');
  const [liveStreaming, setLiveStreaming] = useState(false);
  const supported = isVoiceCaptureSupported();

  const sessionRef = useRef<VoiceCaptureSession | null>(null);
  const streamerRef = useRef<LiveSpeechTranscriber | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const levelRef = useRef(0);
  const startedAtRef = useRef(0);
  const phaseRef = useRef<VoiceDictationPhase>('idle');
  const startSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const onTranscribeRef = useRef(onTranscribe);
  const onPartialRef = useRef(onPartialTranscript);
  const onTranscriptRef = useRef(onTranscript);
  const onAutoSubmitRef = useRef(onAutoSubmit);
  const onCancelTranscriptRef = useRef(onCancelTranscript);
  const onBeforeStartRef = useRef(onBeforeStart);

  onTranscribeRef.current = onTranscribe;
  onPartialRef.current = onPartialTranscript;
  onTranscriptRef.current = onTranscript;
  onAutoSubmitRef.current = onAutoSubmit;
  onCancelTranscriptRef.current = onCancelTranscript;
  onBeforeStartRef.current = onBeforeStart;

  const updatePhase = useCallback((next: VoiceDictationPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const cancel = useCallback(() => {
    startSeqRef.current++;
    const wasActive = phaseRef.current !== 'idle';
    sessionRef.current?.cancel();
    sessionRef.current = null;
    streamerRef.current?.dispose();
    streamerRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    levelRef.current = 0;
    if (mountedRef.current) {
      setLiveStreaming(false);
      setElapsedMs(0);
    }
    if (wasActive) onCancelTranscriptRef.current?.();
    if (mountedRef.current) updatePhase('idle');
    else phaseRef.current = 'idle';
  }, [updatePhase]);

  const finish = useCallback(
    async (options?: { autoSubmit?: boolean }) => {
      const activeSession = sessionRef.current;
      if (!activeSession || phaseRef.current !== 'recording') return;
      const streamer = streamerRef.current;
      sessionRef.current = null;
      streamerRef.current = null;
      levelRef.current = 0;
      setLiveStreaming(false);
      updatePhase('transcribing');

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        let text = '';
        if (streamer && activeSession.hasLivePcm() && streamer.hasAudio && streamer.hasSpeech) {
          // Mic can release immediately; streamer flushes only any remaining unsent tail (~0-300 ms).
          activeSession.cancel();
          text = (await streamer.finalize(controller.signal)).trim();
          streamer.dispose();
        } else {
          streamer?.dispose();
          const captured = await activeSession.stop();
          if (!mountedRef.current || controller.signal.aborted) return;
          text = (await onTranscribeRef.current(captured, controller.signal, { replace: true })).trim();
        }
        if (!mountedRef.current || controller.signal.aborted) return;
        if (!text) {
          onCancelTranscriptRef.current?.();
          if (!options?.autoSubmit) {
            setNotice('No speech was detected. Try speaking again.');
          }
        } else {
          setNotice('');
          if (options?.autoSubmit && onAutoSubmitRef.current) {
            onAutoSubmitRef.current(text);
          } else {
            onTranscriptRef.current(text);
          }
        }
      } catch (error) {
        if (!mountedRef.current || controller.signal.aborted) return;
        onCancelTranscriptRef.current?.();
        if (error instanceof VoiceCaptureError) {
          setNotice(error.message);
        } else {
          setNotice(errorText(error));
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        if (mountedRef.current) {
          setElapsedMs(0);
          updatePhase('idle');
        } else {
          phaseRef.current = 'idle';
        }
      }
    },
    [updatePhase],
  );

  const start = useCallback(async () => {
    if (!enabled || disabled || !supported || phaseRef.current !== 'idle' || !mountedRef.current) return;
    const seq = ++startSeqRef.current;
    const currentPhase = (): VoiceDictationPhase => phaseRef.current;
    updatePhase('starting');
    setNotice('');
    onBeforeStartRef.current?.();

    const streamer = new LiveSpeechTranscriber({
      transcribe: (audio, signal, opts) => onTranscribeRef.current(audio, signal, opts),
      onPartial: partial => {
        if (!mountedRef.current || startSeqRef.current !== seq || currentPhase() !== 'recording') return;
        onPartialRef.current?.(partial);
      },
    });
    streamerRef.current = streamer;

    try {
      const session = await startVoiceCapture({
        maxDurationMs: MAX_VOICE_DURATION_MS,
        onLevel: level => {
          if (startSeqRef.current === seq) levelRef.current = level;
        },
        onPcm16k: (samples, isSpeech) => {
          if (!mountedRef.current || startSeqRef.current !== seq || currentPhase() !== 'recording') return;
          setLiveStreaming(true);
          streamer.pushSamples(samples, isSpeech);
        },
        onVadTick: isSpeech => {
          if (!mountedRef.current || startSeqRef.current !== seq || currentPhase() !== 'recording') return;
          streamer.tick(isSpeech);
        },
        onSilencePause: () => {
          if (mountedRef.current && startSeqRef.current === seq && currentPhase() === 'recording') {
            void finish({ autoSubmit: true });
          }
        },
        onAutoStop: () => {
          if (mountedRef.current && startSeqRef.current === seq && currentPhase() === 'recording') {
            void finish({ autoSubmit: false });
          }
        },
        onTrackEnded: () => {
          if (mountedRef.current && startSeqRef.current === seq && currentPhase() === 'recording') {
            void finish({ autoSubmit: false });
          }
        },
      });
      if (!mountedRef.current || startSeqRef.current !== seq || currentPhase() !== 'starting') {
        session.cancel();
        streamer.dispose();
        if (streamerRef.current === streamer) streamerRef.current = null;
        return;
      }
      sessionRef.current = session;
      startedAtRef.current = Date.now();
      setElapsedMs(0);
      updatePhase('recording');
    } catch (error) {
      streamer.dispose();
      if (streamerRef.current === streamer) streamerRef.current = null;
      if (!mountedRef.current || startSeqRef.current !== seq) return;
      setLiveStreaming(false);
      setNotice(error instanceof VoiceCaptureError ? error.message : errorText(error));
      updatePhase('idle');
    }
  }, [disabled, enabled, finish, supported, updatePhase]);

  // Live clock tick during recording.
  useEffect(() => {
    if (phase !== 'recording') return;
    const interval = setInterval(() => {
      setElapsedMs(Date.now() - startedAtRef.current);
    }, 200);
    return () => clearInterval(interval);
  }, [phase]);

  // Escape cancels recording or in-flight transcription cleanly.
  useEffect(() => {
    if (phase === 'idle') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cancel, phase]);

  // Always release the microphone if the component unmounts or page hides.
  useEffect(() => {
    mountedRef.current = true;
    const onPageHide = () => {
      startSeqRef.current++;
      sessionRef.current?.cancel();
      sessionRef.current = null;
      streamerRef.current?.dispose();
      streamerRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
      levelRef.current = 0;
      if (mountedRef.current) {
        setLiveStreaming(false);
        setElapsedMs(0);
        updatePhase('idle');
      } else {
        phaseRef.current = 'idle';
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('pagehide', onPageHide);
      onPageHide();
    };
  }, [updatePhase]);

  const dismissNotice = useCallback(() => setNotice(''), []);

  return {
    available: enabled && supported,
    phase,
    elapsedMs,
    notice,
    liveStreaming,
    levelRef,
    start,
    finish,
    cancel,
    dismissNotice,
  };
}

export function VoiceDictationButton({ disabled, onStart }: { disabled: boolean; onStart: () => void }) {
  return (
    <button
      type="button"
      className="voice-mic-button"
      aria-label="Dictate message"
      title="Dictate"
      disabled={disabled}
      onClick={onStart}
    >
      <Mic size={18} />
    </button>
  );
}

export function VoiceDictationBar({
  phase,
  elapsedMs,
  liveStreaming,
  levelRef,
  onCancel,
  onFinish,
}: {
  phase: Exclude<VoiceDictationPhase, 'idle'>;
  elapsedMs: number;
  liveStreaming?: boolean;
  levelRef: React.MutableRefObject<number>;
  onCancel: () => void;
  onFinish: () => void;
}) {
  const nearLimit = phase === 'recording' && elapsedMs >= MAX_VOICE_DURATION_MS - 10_000;
  return (
    <div className={`voice-bar voice-bar-${phase}`} role="status" aria-live="polite">
      <div className="voice-bar-track">
        {phase === 'recording' ? (
          <>
            <span className="voice-rec-dot" aria-hidden="true" />
            <VoiceWaveform levelRef={levelRef} active={true} />
            {liveStreaming && <span className="voice-live-hint">Pause to send</span>}
            <span className={`voice-timer${nearLimit ? ' near-limit' : ''}`}>{formatClock(elapsedMs)}</span>
          </>
        ) : (
          <div className="voice-transcribing-label">
            <LoaderCircle size={15} className="spin" aria-hidden="true" />
            <span>{phase === 'starting' ? 'Starting microphone…' : 'Transcribing…'}</span>
          </div>
        )}
      </div>
      <div className="voice-bar-actions">
        <button
          type="button"
          className="voice-action-cancel"
          aria-label={
            phase === 'recording'
              ? 'Cancel dictation'
              : phase === 'starting'
                ? 'Cancel microphone startup'
                : 'Cancel transcription'
          }
          title="Cancel (Esc)"
          onClick={onCancel}
        >
          <X size={17} />
        </button>
        {phase === 'recording' ? (
          <button
            type="button"
            className="voice-action-confirm"
            aria-label="Finish dictation"
            title="Transcribe"
            onClick={onFinish}
          >
            <Check size={18} />
          </button>
        ) : (
          <button
            type="button"
            className="voice-action-confirm"
            aria-label={phase === 'starting' ? 'Starting microphone' : 'Transcribing audio'}
            disabled
          >
            <LoaderCircle size={17} className="spin" />
          </button>
        )}
      </div>
    </div>
  );
}

export function VoiceDictationNotice({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  if (!message) return null;
  return (
    <div className="voice-notice" role="alert">
      <span>{message}</span>
      <button type="button" className="icon-button" aria-label="Dismiss voice notice" onClick={onDismiss}>
        <X size={14} />
      </button>
    </div>
  );
}
