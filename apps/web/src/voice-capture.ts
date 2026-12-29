import { MAX_RPC_REASSEMBLED_BYTES } from '@briand/shared/confidential-channel';

export type SpeechAudioFormat = 'wav' | 'webm' | 'mp4' | 'm4a' | 'ogg' | 'mp3';

export const MAX_VOICE_DURATION_MS = 120_000;
// Keep base64 + JSON RPC envelope strictly under MAX_RPC_REASSEMBLED_BYTES (8 MiB).
const MAX_VOICE_BYTES = Math.floor(((MAX_RPC_REASSEMBLED_BYTES - 16_384) * 3) / 4);
const MIN_DURATION_MS = 250;
const SILENCE_PEAK_THRESHOLD = 0.0025;
const STOP_RECORDER_TIMEOUT_MS = 2_500;

type VoiceCaptureErrorCode =
  'unsupported' | 'permission-denied' | 'no-device' | 'device-busy' | 'empty-audio' | 'too-large' | 'capture-failed';

export class VoiceCaptureError extends Error {
  constructor(
    public readonly code: VoiceCaptureErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'VoiceCaptureError';
  }
}

export interface CapturedVoiceAudio {
  audio: string;
  format: SpeechAudioFormat;
  durationMs: number;
  bytes: number;
}

export interface VoiceCaptureSession {
  stop: () => Promise<CapturedVoiceAudio>;
  cancel: () => void;
}

interface StartVoiceCaptureOptions {
  onLevel?: (level: number) => void;
  onSilencePause?: () => void;
  onAutoStop?: () => void;
  onTrackEnded?: () => void;
  maxDurationMs?: number;
  /** Silence duration after speech before auto-submitting dictation (ms). */
  silenceHangoverMs?: number;
  /** Minimum continuous speech before silence auto-submit can fire (ms). */
  minSpeechMs?: number;
}

export function isVoiceCaptureSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (window.isSecureContext === false) return false;
  return typeof navigator.mediaDevices?.getUserMedia === 'function' && typeof MediaRecorder !== 'undefined';
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const step = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += step) {
    const slice = bytes.subarray(offset, offset + step);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(''));
}

function detectFormatFromBytes(bytes: Uint8Array, fallback: SpeechAudioFormat): SpeechAudioFormat {
  const ascii = (start: number, end: number) =>
    String.fromCharCode(...bytes.subarray(start, Math.min(end, bytes.length)));
  if (bytes.length >= 44 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'wav';
  if (bytes.length >= 8 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return 'webm';
  }
  if (bytes.length >= 16 && ascii(4, 8) === 'ftyp') return 'mp4';
  if (bytes.length >= 16 && ascii(0, 4) === 'OggS') return 'ogg';
  if (bytes.length >= 4 && (ascii(0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0))) {
    return 'mp3';
  }
  return fallback;
}

function formatFromMimeType(mimeType: string): SpeechAudioFormat {
  const lower = mimeType.toLowerCase();
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mp4') || lower.includes('m4a') || lower.includes('aac')) return 'mp4';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  return 'webm';
}

function chooseRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  return candidates.find(type => {
    try {
      return MediaRecorder.isTypeSupported(type);
    } catch {
      return false;
    }
  });
}

export function getAudioContextConstructor(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
}

async function encodeCapturedBlob(
  blob: Blob,
  fallbackFormat: SpeechAudioFormat,
  elapsedMs: number,
  analyserPeak: number,
  sawAnalyserFrames: boolean,
): Promise<CapturedVoiceAudio> {
  const rawBytes = new Uint8Array(await blob.arrayBuffer());
  if (!rawBytes.byteLength) {
    throw new VoiceCaptureError('empty-audio', 'No speech was detected. Try speaking again.');
  }
  if (elapsedMs < MIN_DURATION_MS && rawBytes.byteLength < 512) {
    throw new VoiceCaptureError('empty-audio', 'Recording was too short. Try speaking again.');
  }
  if (sawAnalyserFrames && analyserPeak < SILENCE_PEAK_THRESHOLD) {
    throw new VoiceCaptureError('empty-audio', 'No speech was detected. Check your microphone and try again.');
  }
  if (rawBytes.byteLength > MAX_VOICE_BYTES) {
    throw new VoiceCaptureError('too-large', 'That recording is too long. Keep dictations under 2 minutes.');
  }
  return {
    audio: bytesToBase64(rawBytes),
    format: detectFormatFromBytes(rawBytes, fallbackFormat),
    durationMs: Math.max(elapsedMs, MIN_DURATION_MS),
    bytes: rawBytes.byteLength,
  };
}

function mapGetUserMediaError(error: unknown): VoiceCaptureError {
  if (error instanceof VoiceCaptureError) return error;
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return new VoiceCaptureError(
      'permission-denied',
      'Microphone access is blocked. Allow microphone permission in your browser settings and try again.',
    );
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return new VoiceCaptureError('no-device', 'No microphone was found on this device.');
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return new VoiceCaptureError(
      'device-busy',
      'Your microphone could not be started because another app may be using it.',
    );
  }
  return new VoiceCaptureError('capture-failed', 'Could not start microphone recording. Please try again.');
}

interface MicMonitorFrame {
  now: number;
  rms: number;
  visualLevel: number;
  speechBandActive: boolean;
}

interface MicMonitorHandle {
  readonly stream: MediaStream;
  sawAnalyserFrames: () => boolean;
  dispose: () => void;
}

/** Microphone capture + Web Audio RMS/speech-band analyser for voice dictation. */
async function createMicMonitor(options: {
  unsupportedMessage: string;
  onFrame: (frame: MicMonitorFrame) => void;
  onTrackEnded?: () => void;
}): Promise<MicMonitorHandle> {
  if (!isVoiceCaptureSupported()) {
    throw new VoiceCaptureError('unsupported', options.unsupportedMessage);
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

  let disposed = false;
  let rafId: number | undefined;
  let meterCtx: AudioContext | undefined;
  let sawAnalyserFrames = false;

  for (const track of stream.getTracks()) {
    track.onended = () => {
      if (!disposed) options.onTrackEnded?.();
    };
  }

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
      const hasFreq =
        typeof analyser.getByteFrequencyData === 'function' &&
        typeof analyser.frequencyBinCount === 'number' &&
        analyser.frequencyBinCount > 0;
      const freqData = hasFreq ? new Uint8Array(analyser.frequencyBinCount) : undefined;
      const sampleRate = ctx.sampleRate || 48_000;
      const binHz = hasFreq ? sampleRate / analyser.fftSize : 0;
      const speechLowBin = hasFreq ? Math.max(1, Math.floor(120 / binHz)) : 0;
      const speechHighBin = hasFreq ? Math.min(analyser.frequencyBinCount - 1, Math.ceil(3400 / binHz)) : 0;
      const highCapBin = hasFreq ? Math.min(analyser.frequencyBinCount - 1, Math.ceil(8000 / binHz)) : 0;

      const tick = () => {
        if (disposed) return;
        const now = Date.now();
        const ctxRunning = ctx.state === undefined || (ctx.state as string) === 'running';
        analyser.getByteTimeDomainData(timeData);
        let sumSq = 0;
        for (let i = 0; i < timeData.length; i++) {
          const sample = (timeData[i] - 128) / 128;
          sumSq += sample * sample;
        }
        const rms = Math.sqrt(sumSq / timeData.length);
        if (ctxRunning) sawAnalyserFrames = true;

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

        const visualLevel = Math.min(1, Math.pow(Math.min(1, rms * 4.5), 0.72));
        options.onFrame({ now, rms, visualLevel, speechBandActive });
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    } catch {
      // Waveform & VAD fall back cleanly if browser restricts AudioContext metering.
    }
  }

  return {
    stream,
    sawAnalyserFrames: () => sawAnalyserFrames,
    dispose() {
      if (disposed) return;
      disposed = true;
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

/** Stops an active MediaRecorder and resolves its concatenated Blob, with timeout safety. */
function stopRecorderToBlob(
  recorder: MediaRecorder,
  chunks: Blob[],
  fallbackMime: string | undefined,
  errorMessage: string,
  timeoutMs?: number,
): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    const type = recorder.mimeType || fallbackMime || 'audio/webm';
    if (recorder.state === 'inactive') {
      resolve(new Blob(chunks, { type }));
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      recorder.removeEventListener('stop', onStop);
      recorder.removeEventListener('error', onError);
      cb();
    };
    const onStop = () => finish(() => resolve(new Blob(chunks, { type })));
    const onError = () => finish(() => reject(new VoiceCaptureError('capture-failed', errorMessage)));
    if (timeoutMs !== undefined) timer = setTimeout(onStop, timeoutMs);
    recorder.addEventListener('stop', onStop, { once: true });
    recorder.addEventListener('error', onError, { once: true });
    try {
      recorder.stop();
    } catch {
      onStop();
    }
  });
}

/** Adaptive dual-threshold hysteresis VAD tracker for dictation silence auto-submit. */
class HysteresisVad {
  private noiseFloor = 0.005;
  private speechDetected = false;
  private candidateSince = 0;
  private startedAt = 0;
  private lastVoiceAt = 0;

  constructor(
    private readonly onsetHoldMs: number,
    private readonly minSpeechMs: number,
    private readonly silenceHangoverMs: number,
  ) {}

  update(now: number, rms: number, speechBandActive: boolean) {
    const onset = rms >= Math.max(0.012, this.noiseFloor * 2.5) && speechBandActive;
    const sustain = rms >= Math.max(0.007, this.noiseFloor * 1.7);
    if (!this.speechDetected) {
      if (!onset) {
        this.noiseFloor = this.noiseFloor * 0.97 + Math.min(0.025, rms) * 0.03;
        this.candidateSince = 0;
        return 'idle' as const;
      }
      if (!this.candidateSince) this.candidateSince = now;
      else if (now - this.candidateSince >= this.onsetHoldMs) {
        this.speechDetected = true;
        this.startedAt = this.candidateSince;
        this.lastVoiceAt = now;
        return 'started' as const;
      }
      return 'none' as const;
    }
    if (sustain) this.lastVoiceAt = now;
    if (now - this.startedAt >= this.minSpeechMs && now - this.lastVoiceAt >= this.silenceHangoverMs) {
      return 'commit' as const;
    }
    return 'speech' as const;
  }
}

export async function startVoiceCapture(options: StartVoiceCaptureOptions = {}): Promise<VoiceCaptureSession> {
  const chunks: Blob[] = [];
  const startedAt = Date.now();
  let stopped = false;
  let cancelled = false;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let peakRms = 0;
  let pauseTriggered = false;
  const vad = new HysteresisVad(120, options.minSpeechMs ?? 350, options.silenceHangoverMs ?? 2_000);

  const mic = await createMicMonitor({
    unsupportedMessage: 'Voice dictation is not supported in this browser.',
    onTrackEnded: () => {
      if (!stopped && !cancelled) options.onTrackEnded?.();
    },
    onFrame: ({ now, rms, visualLevel, speechBandActive }) => {
      if (rms > peakRms) peakRms = rms;
      options.onLevel?.(visualLevel);
      if (stopped || cancelled || pauseTriggered) return;
      if (vad.update(now, rms, speechBandActive) === 'commit' && options.onSilencePause) {
        pauseTriggered = true;
        options.onSilencePause();
      }
    },
  });

  const chosenMime = chooseRecorderMimeType();
  let recorder: MediaRecorder;
  try {
    recorder = chosenMime ? new MediaRecorder(mic.stream, { mimeType: chosenMime }) : new MediaRecorder(mic.stream);
  } catch {
    mic.dispose();
    throw new VoiceCaptureError('capture-failed', 'Could not start audio recorder in this browser.');
  }

  const cleanup = () => {
    if (maxTimer !== undefined) {
      clearTimeout(maxTimer);
      maxTimer = undefined;
    }
    mic.dispose();
  };

  recorder.ondataavailable = event => {
    if (event.data && event.data.size > 0) chunks.push(event.data);
  };

  const maxDurationMs = options.maxDurationMs ?? MAX_VOICE_DURATION_MS;
  maxTimer = setTimeout(() => {
    if (!stopped && !cancelled) options.onAutoStop?.();
  }, maxDurationMs);

  try {
    recorder.start(250);
  } catch {
    cleanup();
    throw new VoiceCaptureError('capture-failed', 'Could not start microphone recording.');
  }

  let stopPromise: Promise<CapturedVoiceAudio> | undefined;

  const stop = (): Promise<CapturedVoiceAudio> => {
    if (cancelled) {
      return Promise.reject(new VoiceCaptureError('capture-failed', 'Voice recording was cancelled.'));
    }
    if (stopPromise) return stopPromise;
    stopped = true;
    const elapsedMs = Date.now() - startedAt;

    stopPromise = stopRecorderToBlob(
      recorder,
      chunks,
      chosenMime,
      'Audio recording failed. Please try again.',
      STOP_RECORDER_TIMEOUT_MS,
    ).then(
      async blob => {
        const hadFrames = mic.sawAnalyserFrames();
        cleanup();
        const fallbackFormat = formatFromMimeType(blob.type || recorder.mimeType || chosenMime || '');
        return encodeCapturedBlob(blob, fallbackFormat, elapsedMs, peakRms, hadFrames);
      },
      err => {
        cleanup();
        throw err;
      },
    );

    return stopPromise;
  };

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    try {
      if (recorder.state !== 'inactive') recorder.stop();
    } catch {}
    cleanup();
  };

  return { stop, cancel };
}
