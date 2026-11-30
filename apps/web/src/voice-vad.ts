import {
  chooseRecorderMimeType,
  formatFromMimeType,
  getAudioContextConstructor,
  isVoiceCaptureSupported,
  mapGetUserMediaError,
  normalizeAudioBlob,
  VoiceCaptureError,
  type CapturedVoiceAudio,
} from './voice-capture';

export type VoiceMonitorMode = 'listening' | 'barge-in' | 'paused';

export interface VoiceMonitorOptions {
  handsFree: boolean;
  muted: boolean;
  onLevel?: (level: number) => void;
  onSpeechStart?: () => void;
  onUtterance: (audio: CapturedVoiceAudio) => void;
  onBargeIn: () => void;
  onError?: (error: VoiceCaptureError) => void;
  onTrackEnded?: () => void;
  /** Silence duration after speech before ending a hands-free turn (ms). */
  silenceHangoverMs?: number;
  /** Minimum continuous speech before committing a turn (ms). */
  minSpeechMs?: number;
  /** Maximum single spoken turn duration before auto-committing (ms). */
  maxTurnMs?: number;
}

export interface VoiceMonitorController {
  setMode: (mode: VoiceMonitorMode) => void;
  setMuted: (muted: boolean) => void;
  setHandsFree: (handsFree: boolean) => void;
  commitNow: () => Promise<void>;
  dispose: () => void;
}

const DEFAULT_SILENCE_HANGOVER_MS = 1_100;
const DEFAULT_MIN_SPEECH_MS = 300;
const DEFAULT_MAX_TURN_MS = 45_000;
const IDLE_RECORDER_ROTATE_MS = 15_000;
const BARGE_IN_GRACE_MS = 350;
const BARGE_IN_HOLD_MS = 240;
const SPEECH_ONSET_HOLD_MS = 160;

/** Zero-dependency, CSP-clean Web Audio adaptive VAD + turn recorder built on
 * the browser's native WebRTC AEC / NS / AGC pipeline. */
export async function startVoiceMonitor(
  options: VoiceMonitorOptions,
): Promise<VoiceMonitorController> {
  if (!isVoiceCaptureSupported()) {
    throw new VoiceCaptureError('unsupported', 'Voice mode is not supported in this browser.');
  }

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });
  } catch (error) {
    throw mapGetUserMediaError(error);
  }

  const chosenMime = chooseRecorderMimeType();
  const silenceHangoverMs = options.silenceHangoverMs ?? DEFAULT_SILENCE_HANGOVER_MS;
  const minSpeechMs = options.minSpeechMs ?? DEFAULT_MIN_SPEECH_MS;
  const maxTurnMs = options.maxTurnMs ?? DEFAULT_MAX_TURN_MS;

  let disposed = false;
  let mode: VoiceMonitorMode = 'paused';
  let muted = options.muted;
  let handsFree = options.handsFree;

  const applyTrackMute = () => {
    for (const track of stream.getAudioTracks()) {
      track.enabled = !muted;
    }
  };
  applyTrackMute();

  // Active MediaRecorder segment while in `listening` mode
  let activeSegment: { recorder: MediaRecorder; chunks: Blob[] } | undefined;
  let segmentStartedAt = 0;
  let segmentPeakRms = 0;
  let sawAnalyserFrames = false;
  let committing = false;

  // VAD tracking state
  let noiseFloor = 0.008;
  let speechCandidateSince = 0;
  let speechDetected = false;
  let speechStartedAt = 0;
  let lastVoiceAt = 0;
  let bargeInEnteredAt = 0;
  let bargeInCandidateSince = 0;

  let rafId: number | undefined;
  let meterCtx: AudioContext | undefined;

  const stopRecorderSilently = () => {
    const active = activeSegment;
    activeSegment = undefined;
    speechCandidateSince = 0;
    speechDetected = false;
    speechStartedAt = 0;
    lastVoiceAt = 0;
    segmentPeakRms = 0;
    if (active) {
      active.recorder.ondataavailable = null;
      try {
        if (active.recorder.state !== 'inactive') active.recorder.stop();
      } catch {}
    }
  };

  const startRecorderSegment = () => {
    stopRecorderSilently();
    if (disposed || muted || mode !== 'listening') return;
    try {
      const next = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
      const segmentChunks: Blob[] = [];
      segmentStartedAt = Date.now();
      segmentPeakRms = 0;
      next.ondataavailable = event => {
        if (event.data && event.data.size > 0) segmentChunks.push(event.data);
      };
      next.start(250);
      activeSegment = { recorder: next, chunks: segmentChunks };
    } catch {
      options.onError?.(new VoiceCaptureError('capture-failed', 'Could not start microphone recorder.'));
    }
  };

  const commitSegment = async (allowManualShort = false): Promise<void> => {
    if (disposed || committing || !activeSegment) return;
    committing = true;
    const { recorder: active, chunks: segmentChunks } = activeSegment;
    const elapsedMs = Date.now() - segmentStartedAt;
    const peak = segmentPeakRms;
    const hadFrames = sawAnalyserFrames;
    activeSegment = undefined;
    speechCandidateSince = 0;
    speechDetected = false;
    speechStartedAt = 0;
    lastVoiceAt = 0;
    segmentPeakRms = 0;
    mode = 'paused';

    try {
      const blob = await new Promise<Blob>((resolve, reject) => {
        if (active.state === 'inactive') {
          resolve(new Blob(segmentChunks, { type: active.mimeType || chosenMime || 'audio/webm' }));
          return;
        }
        const onStop = () => {
          active.removeEventListener('stop', onStop);
          active.removeEventListener('error', onError);
          resolve(new Blob(segmentChunks, { type: active.mimeType || chosenMime || 'audio/webm' }));
        };
        const onError = () => {
          active.removeEventListener('stop', onStop);
          active.removeEventListener('error', onError);
          reject(new VoiceCaptureError('capture-failed', 'Audio capture failed. Please try again.'));
        };
        active.addEventListener('stop', onStop, { once: true });
        active.addEventListener('error', onError, { once: true });
        try {
          active.stop();
        } catch {
          onStop();
        }
      });
      if (disposed) return;
      const fallbackFormat = formatFromMimeType(blob.type || active.mimeType || chosenMime || '');
      const captured = await normalizeAudioBlob(blob, fallbackFormat, elapsedMs, peak, hadFrames);
      if (disposed) return;
      options.onUtterance(captured);
    } catch (error) {
      if (disposed) return;
      if (error instanceof VoiceCaptureError && error.code === 'empty-audio' && !allowManualShort) {
        // Quiet ambient trigger in hands-free mode: resume listening silently
        mode = 'listening';
        startRecorderSegment();
      } else {
        options.onError?.(
          error instanceof VoiceCaptureError
            ? error
            : new VoiceCaptureError('capture-failed', 'Could not process voice audio.'),
        );
      }
    } finally {
      committing = false;
    }
  };

  for (const track of stream.getTracks()) {
    track.onended = () => {
      if (!disposed) options.onTrackEnded?.();
    };
  }

  // Adaptive speech-band energy + RMS monitor
  const AudioCtx = getAudioContextConstructor();
  if (AudioCtx && typeof AudioCtx === 'function') {
    try {
      const ctx = new AudioCtx();
      meterCtx = ctx;
      void ctx.resume?.().catch(() => {});
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.5;
      source.connect(analyser);

      const timeData = new Uint8Array(analyser.fftSize);
      const hasFreq = typeof analyser.getByteFrequencyData === 'function' && typeof analyser.frequencyBinCount === 'number' && analyser.frequencyBinCount > 0;
      const freqData = hasFreq ? new Uint8Array(analyser.frequencyBinCount) : undefined;
      const sampleRate = ctx.sampleRate || 48_000;
      const binHz = hasFreq ? sampleRate / analyser.fftSize : 0;
      const speechLowBin = hasFreq ? Math.max(1, Math.floor(280 / binHz)) : 0;
      const speechHighBin = hasFreq ? Math.min(analyser.frequencyBinCount - 1, Math.ceil(3400 / binHz)) : 0;

      const tick = () => {
        if (disposed) return;
        const now = Date.now();
        analyser.getByteTimeDomainData(timeData);
        let sumSq = 0;
        for (let i = 0; i < timeData.length; i++) {
          const sample = (timeData[i] - 128) / 128;
          sumSq += sample * sample;
        }
        const rms = Math.sqrt(sumSq / timeData.length);
        sawAnalyserFrames = true;

        // Check whether energy concentrates in human speech band (280-3400 Hz)
        let speechBandActive = true;
        if (freqData && speechHighBin > speechLowBin) {
          analyser.getByteFrequencyData(freqData);
          let speechEnergy = 0;
          let totalEnergy = 0;
          for (let i = 1; i < freqData.length; i++) {
            const v = freqData[i];
            totalEnergy += v;
            if (i >= speechLowBin && i <= speechHighBin) speechEnergy += v;
          }
          if (totalEnergy > 10) {
            speechBandActive = speechEnergy / totalEnergy >= 0.35;
          }
        }

        const effectiveRms = muted ? 0 : rms;
        const visualLevel = Math.min(1, Math.pow(Math.min(1, effectiveRms * 4.5), 0.72));
        options.onLevel?.(visualLevel);

        if (!muted) {
          if (mode === 'listening' && activeSegment && !committing) {
            if (effectiveRms > segmentPeakRms) segmentPeakRms = effectiveRms;

            const speechThreshold = Math.max(0.022, noiseFloor * 2.4);
            const isSpeechFrame = effectiveRms >= speechThreshold && speechBandActive;

            if (!speechDetected) {
              // Slowly track ambient noise floor while waiting for user speech
              if (!isSpeechFrame) {
                noiseFloor = noiseFloor * 0.97 + Math.min(0.03, effectiveRms) * 0.03;
                speechCandidateSince = 0;
                if (handsFree && now - segmentStartedAt >= IDLE_RECORDER_ROTATE_MS) {
                  startRecorderSegment();
                }
              } else if (handsFree) {
                if (speechCandidateSince === 0) {
                  speechCandidateSince = now;
                } else if (now - speechCandidateSince >= SPEECH_ONSET_HOLD_MS) {
                  speechDetected = true;
                  speechStartedAt = speechCandidateSince;
                  lastVoiceAt = now;
                  options.onSpeechStart?.();
                }
              }
            } else if (handsFree) {
              if (isSpeechFrame) {
                lastVoiceAt = now;
              }
              const spokenDuration = now - speechStartedAt;
              const silentDuration = now - lastVoiceAt;
              if (
                (spokenDuration >= minSpeechMs && silentDuration >= silenceHangoverMs) ||
                spokenDuration >= maxTurnMs
              ) {
                void commitSegment(false);
              }
            }
          } else if (mode === 'barge-in' && handsFree) {
            if (now - bargeInEnteredAt >= BARGE_IN_GRACE_MS) {
              const bargeThreshold = Math.max(0.06, noiseFloor * 3.5);
              if (effectiveRms >= bargeThreshold && speechBandActive) {
                if (bargeInCandidateSince === 0) {
                  bargeInCandidateSince = now;
                } else if (now - bargeInCandidateSince >= BARGE_IN_HOLD_MS) {
                  bargeInCandidateSince = 0;
                  mode = 'paused';
                  options.onBargeIn();
                }
              } else {
                bargeInCandidateSince = 0;
              }
            }
          }
        }

        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    } catch {
      // Fallback: tap-to-send still works via MediaRecorder even without AudioContext.
    }
  }

  return {
    setMode(nextMode) {
      if (disposed) return;
      if (mode === nextMode && (nextMode !== 'listening' || activeSegment)) return;
      mode = nextMode;
      bargeInCandidateSince = 0;
      if (nextMode === 'listening') {
        if (!muted) startRecorderSegment();
      } else {
        stopRecorderSilently();
        if (nextMode === 'barge-in') {
          bargeInEnteredAt = Date.now();
        }
      }
    },
    setMuted(nextMuted) {
      if (disposed || muted === nextMuted) return;
      muted = nextMuted;
      applyTrackMute();
      bargeInCandidateSince = 0;
      if (muted) {
        stopRecorderSilently();
        options.onLevel?.(0);
      } else if (mode === 'listening') {
        startRecorderSegment();
      }
    },
    setHandsFree(nextHandsFree) {
      if (disposed) return;
      handsFree = nextHandsFree;
      speechCandidateSince = 0;
      bargeInCandidateSince = 0;
    },
    async commitNow() {
      if (disposed) return;
      if (mode === 'listening' && activeSegment) {
        await commitSegment(true);
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopRecorderSilently();
      if (rafId !== undefined) {
        cancelAnimationFrame(rafId);
        rafId = undefined;
      }
      for (const track of stream.getTracks()) {
        track.onended = null;
        try {
          track.stop();
        } catch {}
      }
      if (meterCtx) {
        const ctx = meterCtx;
        meterCtx = undefined;
        void ctx.close().catch(() => {});
      }
    },
  };
}
