import { attachPcmTap, STREAM_SAMPLE_RATE, type PcmTapHandle } from './voice-pcm-stream';

export type SpeechAudioFormat = 'wav' | 'webm' | 'mp4' | 'm4a' | 'ogg' | 'mp3';

export const MAX_VOICE_DURATION_MS = 120_000;
export const MAX_VOICE_BYTES = 6 * 1024 * 1024;
const TARGET_SAMPLE_RATE = 16_000;
const MIN_DURATION_MS = 250;
const SILENCE_PEAK_THRESHOLD = 0.0025;

export type VoiceCaptureErrorCode =
  | 'unsupported'
  | 'permission-denied'
  | 'no-device'
  | 'device-busy'
  | 'empty-audio'
  | 'too-large'
  | 'capture-failed';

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
  /** Present when live PCM streaming already transcribed this utterance before pause/commit. */
  transcript?: string;
}

export interface VoiceCaptureSession {
  stop: () => Promise<CapturedVoiceAudio>;
  cancel: () => void;
  hasLivePcm: () => boolean;
}

export interface StartVoiceCaptureOptions {
  onLevel?: (level: number) => void;
  onPcm16k?: (samples: Float32Array, isSpeech: boolean) => void;
  onVadTick?: (isSpeech: boolean) => void;
  onSpeechStart?: () => void;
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
  return (
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof MediaRecorder !== 'undefined'
  );
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const step = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += step) {
    const slice = bytes.subarray(offset, offset + step);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(''));
}

export function encodeMonoWav16k(samples: Float32Array, sampleRate = TARGET_SAMPLE_RATE): Uint8Array {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
    offset += 2;
  }
  return new Uint8Array(buffer);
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

export function formatFromMimeType(mimeType: string): SpeechAudioFormat {
  const lower = mimeType.toLowerCase();
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mp4') || lower.includes('m4a') || lower.includes('aac')) return 'mp4';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  return 'webm';
}

export function chooseRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return undefined;
  }
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];
  return candidates.find(type => {
    try {
      return MediaRecorder.isTypeSupported(type);
    } catch {
      return false;
    }
  });
}

function mixToMono(audioBuffer: AudioBuffer): Float32Array {
  const channels = audioBuffer.numberOfChannels;
  const length = audioBuffer.length;
  if (channels <= 1) return audioBuffer.getChannelData(0);
  const mixed = new Float32Array(length);
  for (let ch = 0; ch < channels; ch++) {
    const data = audioBuffer.getChannelData(ch);
    for (let i = 0; i < length; i++) mixed[i] += data[i] / channels;
  }
  return mixed;
}

function resampleLinear(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return samples;
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcIndex = i * ratio;
    const low = Math.floor(srcIndex);
    const high = Math.min(samples.length - 1, low + 1);
    const frac = srcIndex - low;
    out[i] = samples[low] * (1 - frac) + samples[high] * frac;
  }
  return out;
}

function peakAmplitude(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const abs = Math.abs(samples[i]);
    if (abs > peak) peak = abs;
  }
  return peak;
}

async function resampleTo16kMono(audioBuffer: AudioBuffer): Promise<Float32Array> {
  if (audioBuffer.sampleRate === TARGET_SAMPLE_RATE && audioBuffer.numberOfChannels === 1) {
    return audioBuffer.getChannelData(0);
  }
  const OfflineCtor =
    typeof OfflineAudioContext !== 'undefined'
      ? OfflineAudioContext
      : (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  if (OfflineCtor) {
    try {
      const targetFrames = Math.max(1, Math.ceil(audioBuffer.duration * TARGET_SAMPLE_RATE));
      const offline = new OfflineCtor(1, targetFrames, TARGET_SAMPLE_RATE);
      const source = offline.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(offline.destination);
      source.start(0);
      const rendered = await offline.startRendering();
      return rendered.getChannelData(0);
    } catch {
      // Fall back to deterministic linear resampling below.
    }
  }
  return resampleLinear(mixToMono(audioBuffer), audioBuffer.sampleRate, TARGET_SAMPLE_RATE);
}

export function getAudioContextConstructor(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined;
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  );
}

export async function normalizeAudioBlob(
  blob: Blob,
  fallbackFormat: SpeechAudioFormat,
  elapsedMs: number,
  analyserPeak: number,
  sawAnalyserFrames: boolean,
): Promise<CapturedVoiceAudio> {
  const rawBuffer = await blob.arrayBuffer();
  const rawBytes = new Uint8Array(rawBuffer);
  if (!rawBytes.byteLength) {
    throw new VoiceCaptureError('empty-audio', 'No speech was detected. Try speaking again.');
  }

  const AudioCtx = getAudioContextConstructor();
  if (AudioCtx) {
    const decodeCtx = new AudioCtx();
    try {
      const decoded = await decodeCtx.decodeAudioData(rawBuffer.slice(0));
      const durationMs = Math.max(elapsedMs, Math.round(decoded.duration * 1000));
      if (durationMs < MIN_DURATION_MS) {
        throw new VoiceCaptureError('empty-audio', 'Recording was too short. Hold or speak a little longer.');
      }
      const mono = await resampleTo16kMono(decoded);
      const decodedPeak = peakAmplitude(mono);
      if (decodedPeak < SILENCE_PEAK_THRESHOLD && (!sawAnalyserFrames || analyserPeak < SILENCE_PEAK_THRESHOLD)) {
        throw new VoiceCaptureError('empty-audio', 'No speech was detected. Check your microphone and try again.');
      }
      const wavBytes = encodeMonoWav16k(mono, TARGET_SAMPLE_RATE);
      if (wavBytes.byteLength <= MAX_VOICE_BYTES) {
        return {
          audio: bytesToBase64(wavBytes),
          format: 'wav',
          durationMs,
          bytes: wavBytes.byteLength,
        };
      }
    } catch (error) {
      if (error instanceof VoiceCaptureError) throw error;
      // Fall through to raw encoded container if browser could not decode its own blob.
    } finally {
      void decodeCtx.close().catch(() => {});
    }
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
  const detected = detectFormatFromBytes(rawBytes, fallbackFormat);
  return {
    audio: bytesToBase64(rawBytes),
    format: detected,
    durationMs: Math.max(elapsedMs, MIN_DURATION_MS),
    bytes: rawBytes.byteLength,
  };
}

export function mapGetUserMediaError(error: unknown): VoiceCaptureError {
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

export async function startVoiceCapture(
  options: StartVoiceCaptureOptions = {},
): Promise<VoiceCaptureSession> {
  if (!isVoiceCaptureSupported()) {
    throw new VoiceCaptureError('unsupported', 'Voice dictation is not supported in this browser.');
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
  let recorder: MediaRecorder;
  try {
    recorder = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
  } catch {
    for (const track of stream.getTracks()) track.stop();
    throw new VoiceCaptureError('capture-failed', 'Could not start audio recorder in this browser.');
  }

  const chunks: Blob[] = [];
  const startedAt = Date.now();
  let cleanedUp = false;
  let stopped = false;
  let cancelled = false;
  let rafId: number | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let meterCtx: AudioContext | undefined;
  let pcmTap: PcmTapHandle | null = null;
  let livePcmActive = false;
  let peakRms = 0;
  let sawAnalyserFrames = false;

  // Adaptive VAD state for live PCM streaming & pause-to-submit
  const silenceHangoverMs = options.silenceHangoverMs ?? 1_300;
  const minSpeechMs = options.minSpeechMs ?? 300;
  const SPEECH_ONSET_HOLD_MS = 140;
  const PRE_SPEECH_MAX_SAMPLES = Math.round(STREAM_SAMPLE_RATE * 0.45);
  let noiseFloor = 0.008;
  let speechCandidateSince = 0;
  let speechDetected = false;
  let speechStartedAt = 0;
  let lastVoiceAt = 0;
  let currentSpeechFrame = false;
  let pauseTriggered = false;
  let preSpeechChunks: Float32Array[] = [];
  let preSpeechSamples = 0;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    livePcmActive = false;
    preSpeechChunks = [];
    preSpeechSamples = 0;
    if (pcmTap) {
      pcmTap.dispose();
      pcmTap = null;
    }
    if (rafId !== undefined) {
      cancelAnimationFrame(rafId);
      rafId = undefined;
    }
    if (maxTimer !== undefined) {
      clearTimeout(maxTimer);
      maxTimer = undefined;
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
  };

  // Optional live audio-level meter + adaptive speech-band VAD + live 16 kHz PCM tap.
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

      if (options.onPcm16k) {
        void attachPcmTap(ctx, source, pcm16k => {
          if (cleanedUp || stopped || cancelled) return;
          if (!speechDetected) {
            preSpeechChunks.push(pcm16k);
            preSpeechSamples += pcm16k.length;
            while (preSpeechSamples > PRE_SPEECH_MAX_SAMPLES && preSpeechChunks.length > 1) {
              const dropped = preSpeechChunks.shift()!;
              preSpeechSamples -= dropped.length;
            }
          } else {
            options.onPcm16k?.(pcm16k, currentSpeechFrame);
          }
        }).then(handle => {
          if (cleanedUp || stopped || cancelled) {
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
        if (cleanedUp) return;
        const now = Date.now();
        analyser.getByteTimeDomainData(timeData);
        let sumSq = 0;
        for (let i = 0; i < timeData.length; i++) {
          const normalized = (timeData[i] - 128) / 128;
          sumSq += normalized * normalized;
        }
        const rms = Math.sqrt(sumSq / timeData.length);
        sawAnalyserFrames = true;
        if (rms > peakRms) peakRms = rms;
        // Boost typical speech RMS (~0.02-0.25) onto a pleasant visual [0..1] curve.
        const visualLevel = Math.min(1, Math.pow(Math.min(1, rms * 4.5), 0.72));
        options.onLevel?.(visualLevel);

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

        const speechThreshold = Math.max(0.022, noiseFloor * 2.4);
        const isSpeechFrame = rms >= speechThreshold && speechBandActive;
        currentSpeechFrame = isSpeechFrame;

        if (!stopped && !cancelled && !pauseTriggered) {
          if (!speechDetected) {
            if (!isSpeechFrame) {
              noiseFloor = noiseFloor * 0.97 + Math.min(0.03, rms) * 0.03;
              speechCandidateSince = 0;
            } else if (speechCandidateSince === 0) {
              speechCandidateSince = now;
            } else if (now - speechCandidateSince >= SPEECH_ONSET_HOLD_MS) {
              speechDetected = true;
              speechStartedAt = speechCandidateSince;
              lastVoiceAt = now;
              // Flush rolling pre-speech buffer so initial syllables are never clipped
              if (options.onPcm16k && preSpeechChunks.length) {
                for (const buffered of preSpeechChunks) {
                  options.onPcm16k(buffered, true);
                }
                preSpeechChunks = [];
                preSpeechSamples = 0;
              }
              options.onSpeechStart?.();
            }
          } else {
            if (isSpeechFrame) {
              lastVoiceAt = now;
            }
            options.onVadTick?.(isSpeechFrame);
            if (
              options.onSilencePause &&
              now - speechStartedAt >= minSpeechMs &&
              now - lastVoiceAt >= silenceHangoverMs
            ) {
              pauseTriggered = true;
              options.onSilencePause();
            }
          }
        }

        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    } catch {
      // Waveform falls back cleanly if browser restricts AudioContext metering.
    }
  }

  for (const track of stream.getTracks()) {
    track.onended = () => {
      if (!stopped && !cancelled) options.onTrackEnded?.();
    };
  }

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

    stopPromise = new Promise<Blob>((resolve, reject) => {
      if (recorder.state === 'inactive') {
        resolve(new Blob(chunks, { type: recorder.mimeType || chosenMime || 'audio/webm' }));
        return;
      }
      const onStop = () => {
        recorder.removeEventListener('stop', onStop);
        recorder.removeEventListener('error', onError);
        resolve(new Blob(chunks, { type: recorder.mimeType || chosenMime || 'audio/webm' }));
      };
      const onError = () => {
        recorder.removeEventListener('stop', onStop);
        recorder.removeEventListener('error', onError);
        reject(new VoiceCaptureError('capture-failed', 'Audio recording failed. Please try again.'));
      };
      recorder.addEventListener('stop', onStop, { once: true });
      recorder.addEventListener('error', onError, { once: true });
      try {
        recorder.stop();
      } catch {
        onStop();
      }
    }).then(
      async blob => {
        cleanup();
        const fallbackFormat = formatFromMimeType(blob.type || recorder.mimeType || chosenMime || '');
        return normalizeAudioBlob(blob, fallbackFormat, elapsedMs, peakRms, sawAnalyserFrames);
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

  return { stop, cancel, hasLivePcm: () => livePcmActive };
}
