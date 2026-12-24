import {
  chooseRecorderMimeType,
  createMicMonitor,
  formatFromMimeType,
  HysteresisVad,
  normalizeAudioBlob,
  stopRecorderToBlob,
  VoiceCaptureError,
  type CapturedVoiceAudio,
} from './voice-capture';

export type VoiceMonitorMode = 'listening' | 'barge-in' | 'paused';

export interface VoiceMonitorOptions {
  handsFree: boolean;
  muted: boolean;
  onLevel?: (level: number) => void;
  onSpeechStart?: () => void;
  onSpeechDiscard?: () => void;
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
export async function startVoiceMonitor(options: VoiceMonitorOptions): Promise<VoiceMonitorController> {
  const chosenMime = chooseRecorderMimeType();
  const silenceHangoverMs = options.silenceHangoverMs ?? DEFAULT_SILENCE_HANGOVER_MS;
  const minSpeechMs = options.minSpeechMs ?? DEFAULT_MIN_SPEECH_MS;
  const maxTurnMs = options.maxTurnMs ?? DEFAULT_MAX_TURN_MS;

  let disposed = false;
  let mode: VoiceMonitorMode = 'paused';
  let muted = options.muted;
  let handsFree = options.handsFree;

  // Active MediaRecorder segment while in `listening` mode
  let activeSegment: { recorder: MediaRecorder; chunks: Blob[] } | undefined;
  let stoppingRecorder: Promise<void> | undefined;
  let startingRecorder = false;
  let modeGen = 0;
  let segmentStartedAt = 0;
  let segmentPeakRms = 0;
  let commitGen: number | null = null;
  let commitAbort: AbortController | null = null;
  const isCommitting = () => commitGen !== null && commitGen === modeGen;
  const abortCommit = () => {
    commitAbort?.abort();
    commitAbort = null;
    commitGen = null;
  };
  const bumpModeGen = () => {
    modeGen++;
    abortCommit();
  };

  const vad = new HysteresisVad(SPEECH_ONSET_HOLD_MS, minSpeechMs, silenceHangoverMs, maxTurnMs);
  let bargeInEnteredAt = 0;
  let bargeInCandidateSince = 0;

  let mic!: Awaited<ReturnType<typeof createMicMonitor>>;

  const stopRecorderSilently = (): Promise<void> => {
    const active = activeSegment;
    activeSegment = undefined;
    vad.resetSpeech();
    segmentPeakRms = 0;
    if (!active) return stoppingRecorder ?? Promise.resolve();
    active.recorder.ondataavailable = null;
    if (active.recorder.state === 'inactive') return stoppingRecorder ?? Promise.resolve();
    const wait = stopRecorderToBlob(active.recorder, [], chosenMime, '', STOP_RECORDER_TIMEOUT_MS)
      .catch(() => {})
      .then(() => {
        if (stoppingRecorder === wait) stoppingRecorder = undefined;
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
        const next = chosenMime
          ? new MediaRecorder(mic.stream, { mimeType: chosenMime })
          : new MediaRecorder(mic.stream);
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
    if (disposed || isCommitting() || !activeSegment) return;
    const genAtStart = modeGen;
    commitGen = genAtStart;
    const controller = new AbortController();
    commitAbort?.abort();
    commitAbort = controller;
    const { recorder: active, chunks: segmentChunks } = activeSegment;
    const elapsedMs = Date.now() - segmentStartedAt;
    const peak = segmentPeakRms;
    const hadFrames = mic.sawAnalyserFrames();
    activeSegment = undefined;
    vad.resetSpeech();
    segmentPeakRms = 0;
    mode = 'paused';

    try {
      const blob = await stopRecorderToBlob(
        active,
        segmentChunks,
        chosenMime,
        'Audio capture failed. Please try again.',
        STOP_RECORDER_TIMEOUT_MS,
      );
      if (disposed || genAtStart !== modeGen || controller.signal.aborted) return;
      const fallbackFormat = formatFromMimeType(blob.type || active.mimeType || chosenMime || '');
      const captured = await normalizeAudioBlob(blob, fallbackFormat, elapsedMs, peak, hadFrames);
      if (disposed || genAtStart !== modeGen || controller.signal.aborted) return;
      options.onUtterance(captured);
    } catch (error) {
      if (disposed || genAtStart !== modeGen || controller.signal.aborted) return;
      if (commitGen === genAtStart) commitGen = null;
      if (commitAbort === controller) commitAbort = null;
      if (error instanceof VoiceCaptureError && error.code === 'empty-audio' && !allowManualShort) {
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
      if (commitAbort === controller) commitAbort = null;
      if (commitGen === genAtStart) commitGen = null;
    }
  };

  mic = await createMicMonitor({
    unsupportedMessage: 'Voice mode is not supported in this browser.',
    isMuted: () => muted,
    onTrackEnded: () => {
      if (!disposed) options.onTrackEnded?.();
    },
    onFrame: ({ now, rms: effectiveRms, visualLevel, speechBandActive }) => {
      options.onLevel?.(visualLevel);
      if (muted) return;

      if (mode === 'listening' && activeSegment && !isCommitting()) {
        if (effectiveRms > segmentPeakRms) segmentPeakRms = effectiveRms;

        if (!handsFree && now - segmentStartedAt >= MANUAL_MAX_TURN_MS) {
          void commitSegment(true);
        }

        const event = vad.update(now, effectiveRms, speechBandActive, handsFree);
        if (event === 'idle' && handsFree && now - segmentStartedAt >= IDLE_RECORDER_ROTATE_MS) {
          startRecorderSegment();
        } else if (event === 'started') {
          options.onSpeechStart?.();
        } else if (event === 'commit') {
          void commitSegment(false);
        }
      } else if (mode === 'barge-in' && handsFree) {
        if (now - bargeInEnteredAt >= BARGE_IN_GRACE_MS) {
          const bargeThreshold = Math.max(0.06, vad.noiseFloor * 3.5);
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
    },
  });

  const applyTrackMute = () => {
    for (const track of mic.stream.getAudioTracks()) {
      track.enabled = !muted;
    }
  };
  applyTrackMute();

  const onVisibilityChange = () => {
    if (disposed) return;
    if (document.visibilityState === 'hidden') {
      if (mode === 'listening') void stopRecorderSilently();
    } else if (mode === 'listening' && !muted && !activeSegment && !isCommitting()) {
      startRecorderSegment();
    }
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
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
      bumpModeGen();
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
      bumpModeGen();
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
      vad.clearCandidate();
      bargeInCandidateSince = 0;
    },
    resumeMeter: mic.resumeMeter,
    async commitNow() {
      if (disposed) return;
      if (mode === 'listening' && activeSegment) {
        await commitSegment(true);
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      bumpModeGen();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      void stopRecorderSilently();
      mic.dispose();
    },
  };
}
