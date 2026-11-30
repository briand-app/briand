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
import {
  attachPcmTap,
  LiveSpeechTranscriber,
  STREAM_SAMPLE_RATE,
  type PcmTapHandle,
  type StreamTranscribeFn,
} from './voice-pcm-stream';

export type VoiceMonitorMode = 'listening' | 'barge-in' | 'paused';

export interface VoiceMonitorOptions {
  handsFree: boolean;
  muted: boolean;
  onLevel?: (level: number) => void;
  onSpeechStart?: () => void;
  onSpeechDiscard?: () => void;
  onPartialTranscript?: (text: string) => void;
  onFinalizing?: () => void;
  transcribeStream?: StreamTranscribeFn;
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
  resumeMeter: () => void;
  commitNow: () => Promise<void>;
  dispose: () => void;
}

const DEFAULT_SILENCE_HANGOVER_MS = 1_500;
const DEFAULT_MIN_SPEECH_MS = 350;
const DEFAULT_MAX_TURN_MS = 45_000;
const MANUAL_MAX_TURN_MS = 90_000;
const IDLE_RECORDER_ROTATE_MS = 5_000;
const STOP_RECORDER_TIMEOUT_MS = 2_500;
const BARGE_IN_GRACE_MS = 350;
const BARGE_IN_HOLD_MS = 240;
const SPEECH_ONSET_HOLD_MS = 140;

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
  let stoppingRecorder: Promise<void> | undefined;
  let startingRecorder = false;
  let modeGen = 0;
  let segmentStartedAt = 0;
  let segmentPeakRms = 0;
  let sawAnalyserFrames = false;
  let committing = false;

  // VAD tracking state
  let noiseFloor = 0.005;
  let speechCandidateSince = 0;
  let speechDetected = false;
  let speechStartedAt = 0;
  let lastVoiceAt = 0;
  let bargeInEnteredAt = 0;
  let bargeInCandidateSince = 0;

  let rafId: number | undefined;
  let meterCtx: AudioContext | undefined;
  let pcmTap: PcmTapHandle | null = null;
  let livePcmActive = false;
  let currentSpeechFrame = false;
  // Keep 1.0 s of pre-speech audio so quiet opening words ("I'm going to...") are never clipped
  const PRE_SPEECH_MAX_SAMPLES = Math.round(STREAM_SAMPLE_RATE * 1.0);
  let preSpeechChunks: Float32Array[] = [];
  let preSpeechSamples = 0;

  const liveTranscriber = options.transcribeStream
    ? new LiveSpeechTranscriber({
        transcribe: options.transcribeStream,
        onPartial: text => {
          if (disposed || mode !== 'listening' || committing) return;
          if (speechDetected || !handsFree) {
            options.onPartialTranscript?.(text);
          }
        },
      })
    : null;

  const resetLiveBuffers = () => {
    liveTranscriber?.reset();
    preSpeechChunks = [];
    preSpeechSamples = 0;
  };

  const stopRecorderSilently = (): Promise<void> => {
    const active = activeSegment;
    activeSegment = undefined;
    speechCandidateSince = 0;
    speechDetected = false;
    speechStartedAt = 0;
    lastVoiceAt = 0;
    segmentPeakRms = 0;
    resetLiveBuffers();
    if (!active) return stoppingRecorder ?? Promise.resolve();
    active.recorder.ondataavailable = null;
    if (active.recorder.state === 'inactive') return stoppingRecorder ?? Promise.resolve();
    const wait = new Promise<void>(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        active.recorder.removeEventListener('stop', finish);
        active.recorder.removeEventListener('error', finish);
        if (stoppingRecorder === wait) stoppingRecorder = undefined;
        resolve();
      };
      const timer = setTimeout(finish, STOP_RECORDER_TIMEOUT_MS);
      active.recorder.addEventListener('stop', finish, { once: true });
      active.recorder.addEventListener('error', finish, { once: true });
      try {
        active.recorder.stop();
      } catch {
        finish();
      }
    });
    stoppingRecorder = wait;
    return wait;
  };

  const startRecorderSegment = () => {
    if (disposed || muted || mode !== 'listening' || startingRecorder) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const gen = modeGen;
    const launch = () => {
      if (disposed || muted || mode !== 'listening' || gen !== modeGen || activeSegment || startingRecorder) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      startingRecorder = true;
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
        mode = 'paused';
        options.onError?.(new VoiceCaptureError('capture-failed', 'Could not start microphone recorder.'));
      } finally {
        startingRecorder = false;
      }
    };
    if (activeSegment || stoppingRecorder) {
      void stopRecorderSilently().then(launch);
    } else {
      launch();
    }
  };

  const commitSegment = async (allowManualShort = false): Promise<void> => {
    if (disposed || committing || !activeSegment) return;
    committing = true;
    const genAtStart = modeGen;
    const { recorder: active, chunks: segmentChunks } = activeSegment;
    const elapsedMs = Date.now() - segmentStartedAt;
    const peak = segmentPeakRms;
    const hadFrames = sawAnalyserFrames;
    const useLiveStream = Boolean(
      liveTranscriber &&
      livePcmActive &&
      liveTranscriber.hasAudio &&
      (liveTranscriber.hasSpeech || allowManualShort),
    );
    activeSegment = undefined;
    speechCandidateSince = 0;
    speechDetected = false;
    speechStartedAt = 0;
    lastVoiceAt = 0;
    segmentPeakRms = 0;
    mode = 'paused';

    try {
      if (useLiveStream && liveTranscriber) {
        active.ondataavailable = null;
        try {
          if (active.state !== 'inactive') active.stop();
        } catch {}
        options.onFinalizing?.();
        const transcript = (await liveTranscriber.finalize()).trim();
        resetLiveBuffers();
        if (disposed || genAtStart !== modeGen) return;
        if (!transcript) {
          if (!allowManualShort) {
            if (!muted) {
              mode = 'listening';
              startRecorderSegment();
              options.onSpeechDiscard?.();
            }
          } else {
            options.onError?.(
              new VoiceCaptureError('empty-audio', 'No speech was detected. Try speaking again.'),
            );
          }
          return;
        }
        options.onUtterance({
          audio: '',
          format: 'wav',
          durationMs: elapsedMs,
          bytes: 0,
          transcript,
        });
        return;
      }

      resetLiveBuffers();
      const blob = await new Promise<Blob>((resolve, reject) => {
        if (active.state === 'inactive') {
          resolve(new Blob(segmentChunks, { type: active.mimeType || chosenMime || 'audio/webm' }));
          return;
        }
        let settled = false;
        const onStop = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          active.removeEventListener('stop', onStop);
          active.removeEventListener('error', onError);
          resolve(new Blob(segmentChunks, { type: active.mimeType || chosenMime || 'audio/webm' }));
        };
        const onError = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          active.removeEventListener('stop', onStop);
          active.removeEventListener('error', onError);
          reject(new VoiceCaptureError('capture-failed', 'Audio capture failed. Please try again.'));
        };
        const timer = setTimeout(onStop, STOP_RECORDER_TIMEOUT_MS);
        active.addEventListener('stop', onStop, { once: true });
        active.addEventListener('error', onError, { once: true });
        try {
          active.stop();
        } catch {
          onStop();
        }
      });
      if (disposed || genAtStart !== modeGen) return;
      const fallbackFormat = formatFromMimeType(blob.type || active.mimeType || chosenMime || '');
      const captured = await normalizeAudioBlob(blob, fallbackFormat, elapsedMs, peak, hadFrames);
      if (disposed || genAtStart !== modeGen) return;
      options.onUtterance(captured);
    } catch (error) {
      if (disposed || genAtStart !== modeGen) return;
      if (error instanceof VoiceCaptureError && error.code === 'empty-audio' && !allowManualShort) {
        // Quiet ambient trigger in hands-free mode: revert UI and resume listening silently
        if (!muted) {
          mode = 'listening';
          startRecorderSegment();
          options.onSpeechDiscard?.();
        }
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

  const onVisibilityChange = () => {
    if (disposed) return;
    if (document.visibilityState === 'hidden') {
      if (mode === 'listening') {
        void stopRecorderSilently();
      }
    } else if (mode === 'listening' && !muted && !activeSegment && !committing) {
      startRecorderSegment();
    }
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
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
      const speechLowBin = hasFreq ? Math.max(1, Math.floor(120 / binHz)) : 0;
      const speechHighBin = hasFreq ? Math.min(analyser.frequencyBinCount - 1, Math.ceil(3400 / binHz)) : 0;
      const highCapBin = hasFreq ? Math.min(analyser.frequencyBinCount - 1, Math.ceil(8000 / binHz)) : 0;

      if (liveTranscriber) {
        void attachPcmTap(ctx, source, pcm16k => {
          if (disposed || muted || mode !== 'listening' || committing) return;
          if (!handsFree) {
            liveTranscriber.pushSamples(pcm16k, true);
          } else if (!speechDetected) {
            preSpeechChunks.push(pcm16k);
            preSpeechSamples += pcm16k.length;
            while (preSpeechSamples > PRE_SPEECH_MAX_SAMPLES && preSpeechChunks.length > 1) {
              const dropped = preSpeechChunks.shift()!;
              preSpeechSamples -= dropped.length;
            }
          } else {
            liveTranscriber.pushSamples(pcm16k, currentSpeechFrame);
          }
        }).then(handle => {
          if (disposed) {
            handle?.dispose();
            return;
          }
          if (handle) {
            pcmTap = handle;
            livePcmActive = true;
          }
        });
      }

      const tick = () => {
        if (disposed) return;
        const now = Date.now();
        const ctxRunning = (ctx.state as string) === 'running';
        analyser.getByteTimeDomainData(timeData);
        let sumSq = 0;
        for (let i = 0; i < timeData.length; i++) {
          const sample = (timeData[i] - 128) / 128;
          sumSq += sample * sample;
        }
        const rms = Math.sqrt(sumSq / timeData.length);
        if (ctxRunning) sawAnalyserFrames = true;

        // Compare mean per-bin dB energy in human speech band (120-3400 Hz)
        // vs high non-speech band (3400-8000 Hz) so 48 kHz mics stay accurate.
        let speechBandActive = true;
        if (freqData && speechHighBin > speechLowBin && highCapBin > speechHighBin) {
          analyser.getByteFrequencyData(freqData);
          let speechSum = 0;
          const speechCount = speechHighBin - speechLowBin + 1;
          for (let i = speechLowBin; i <= speechHighBin; i++) speechSum += freqData[i];
          let highSum = 0;
          const highCount = highCapBin - speechHighBin;
          for (let i = speechHighBin + 1; i <= highCapBin; i++) highSum += freqData[i];
          const speechMean = speechSum / speechCount;
          const highMean = highSum / highCount;
          if (speechMean > 0 || highMean > 0) {
            speechBandActive = speechMean >= highMean * 0.9;
          }
        }

        const effectiveRms = muted ? 0 : rms;
        const visualLevel = Math.min(1, Math.pow(Math.min(1, effectiveRms * 4.5), 0.72));
        options.onLevel?.(visualLevel);

        if (!muted) {
          if (mode === 'listening' && activeSegment && !committing) {
            if (effectiveRms > segmentPeakRms) segmentPeakRms = effectiveRms;

            if (!handsFree && now - segmentStartedAt >= MANUAL_MAX_TURN_MS) {
              void commitSegment(true);
            }

            const onsetThreshold = Math.max(0.012, noiseFloor * 2.5);
            const sustainThreshold = Math.max(0.007, noiseFloor * 1.7);
            const isSpeechOnset = effectiveRms >= onsetThreshold && speechBandActive;
            const isSpeechSustain = effectiveRms >= sustainThreshold;
            currentSpeechFrame = speechDetected ? isSpeechSustain : isSpeechOnset;

            if (!speechDetected) {
              // Slowly track ambient noise floor while waiting for user speech
              if (!isSpeechOnset) {
                noiseFloor = noiseFloor * 0.97 + Math.min(0.025, effectiveRms) * 0.03;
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
                  if (liveTranscriber && preSpeechChunks.length) {
                    for (const buffered of preSpeechChunks) {
                      liveTranscriber.pushSamples(buffered, true, now);
                    }
                    preSpeechChunks = [];
                    preSpeechSamples = 0;
                  }
                  options.onSpeechStart?.();
                }
              }
            } else if (handsFree) {
              if (isSpeechSustain) {
                lastVoiceAt = now;
              }
              liveTranscriber?.tick(isSpeechSustain, now);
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
      if (nextMode === 'barge-in') {
        bargeInEnteredAt = Date.now();
        bargeInCandidateSince = 0;
        if (mode === 'barge-in') return;
      } else if (mode === nextMode && (nextMode !== 'listening' || activeSegment)) {
        return;
      }
      modeGen++;
      mode = nextMode;
      bargeInCandidateSince = 0;
      if (nextMode === 'listening') {
        if (!muted) startRecorderSegment();
      } else {
        void stopRecorderSilently();
      }
    },
    setMuted(nextMuted) {
      if (disposed || muted === nextMuted) return;
      modeGen++;
      muted = nextMuted;
      applyTrackMute();
      bargeInCandidateSince = 0;
      if (muted) {
        void stopRecorderSilently();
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
    resumeMeter() {
      if (!disposed && meterCtx && (meterCtx.state as string) !== 'running') {
        void meterCtx.resume?.().catch(() => {});
      }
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
      modeGen++;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      livePcmActive = false;
      if (pcmTap) {
        pcmTap.dispose();
        pcmTap = null;
      }
      liveTranscriber?.dispose();
      void stopRecorderSilently();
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
