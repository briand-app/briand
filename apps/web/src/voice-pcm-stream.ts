import { bytesToBase64, encodeMonoWav16k, type CapturedVoiceAudio } from './voice-capture';

export const STREAM_SAMPLE_RATE = 16_000;
const SILENCE_PEAK_THRESHOLD = 0.0025;
const MIN_WINDOW_SAMPLES = Math.round(STREAM_SAMPLE_RATE * 0.5);
const DEFAULT_CHUNK_INTERVAL_MS = 1_200;
const DEFAULT_PAUSE_REFINE_MS = 500;
const DEFAULT_MAX_WINDOW_MS = 20_000;
const MAX_TOTAL_STREAM_SAMPLES = STREAM_SAMPLE_RATE * 125;

/** Stateful anti-aliased downsampler that preserves fractional sample phase across
 * arbitrary AudioWorklet / ScriptProcessor chunk boundaries (critical for 44.1 kHz mics). */
export class PcmResampler {
  private readonly ratio: number;
  private carry = new Float32Array(0);

  constructor(
    private readonly sourceSampleRate: number,
    private readonly targetSampleRate = STREAM_SAMPLE_RATE,
  ) {
    this.ratio = sourceSampleRate > 0 ? sourceSampleRate / targetSampleRate : 1;
  }

  push(samples: Float32Array): Float32Array {
    if (!samples.length) return new Float32Array(0);
    if (this.sourceSampleRate <= 0 || this.sourceSampleRate === this.targetSampleRate) {
      return new Float32Array(samples);
    }

    const input = this.carry.length ? new Float32Array(this.carry.length + samples.length) : samples;
    if (this.carry.length) {
      input.set(this.carry, 0);
      input.set(samples, this.carry.length);
    }

    const outLength = Math.floor(input.length / this.ratio);
    if (outLength <= 0) {
      this.carry = new Float32Array(input);
      return new Float32Array(0);
    }

    const out = new Float32Array(outLength);
    // Exact fractional-edge boxcar integration (zero jitter at 44.1 kHz -> 16 kHz)
    for (let i = 0; i < outLength; i++) {
      const startF = i * this.ratio;
      const endF = (i + 1) * this.ratio;
      const startIdx = Math.floor(startF);
      const endIdx = Math.min(input.length - 1, Math.floor(endF));

      if (startIdx === endIdx) {
        out[i] = input[startIdx];
        continue;
      }

      let acc = input[startIdx] * (1 - (startF - startIdx));
      for (let j = startIdx + 1; j < endIdx; j++) {
        acc += input[j];
      }
      const tailFrac = endF - endIdx;
      if (tailFrac > 0 && endIdx < input.length) {
        acc += input[endIdx] * tailFrac;
      }
      out[i] = acc / this.ratio;
    }

    const consumed = Math.floor(outLength * this.ratio);
    this.carry = consumed < input.length ? input.slice(consumed) : new Float32Array(0);
    return out;
  }

  reset(): void {
    this.carry = new Float32Array(0);
  }
}

function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

/** Merge two adjacent transcript segments cleanly, deduplicating 1–4 word boundary overlaps
 * caused by sliding-window audio overlap and avoiding stray mid-sentence periods. */
export function joinTranscriptParts(prefix: string, next: string): string {
  const left = prefix.trim();
  const right = next.trim();
  if (!left) return right;
  if (!right) return left;

  const leftWords = left.split(/\s+/);
  const rightWords = right.split(/\s+/);
  const maxOverlap = Math.min(4, leftWords.length, rightWords.length);

  for (let k = maxOverlap; k >= 1; k--) {
    let matches = true;
    for (let i = 0; i < k; i++) {
      const a = normalizeWord(leftWords[leftWords.length - k + i]);
      const b = normalizeWord(rightWords[i]);
      if (!a || a !== b) {
        matches = false;
        break;
      }
    }
    if (matches) {
      const head = leftWords.slice(0, leftWords.length - k).join(' ');
      return head ? `${head} ${right}` : right;
    }
  }

  return `${left} ${right}`;
}

export interface PcmTapHandle {
  dispose: () => void;
}

/** Attach a zero-feedback live 16 kHz mono PCM tap onto an existing AudioContext + MediaStreamAudioSourceNode.
 * Prefers a same-origin AudioWorklet (/pcm-capture-worklet.js, CSP script-src 'self' safe),
 * falls back to a muted ScriptProcessorNode, or returns null when unsupported (e.g. minimal mocks). */
export async function attachPcmTap(
  ctx: AudioContext,
  source: MediaStreamAudioSourceNode,
  onPcm16k: (samples: Float32Array) => void,
): Promise<PcmTapHandle | null> {
  const sampleRate = ctx.sampleRate || 48_000;
  const resampler = new PcmResampler(sampleRate, STREAM_SAMPLE_RATE);
  let disposed = false;

  // Path 1: Modern AudioWorklet loaded from static same-origin /pcm-capture-worklet.js
  if (
    typeof AudioWorkletNode !== 'undefined' &&
    ctx.audioWorklet &&
    typeof ctx.audioWorklet.addModule === 'function' &&
    typeof ctx.createGain === 'function'
  ) {
    try {
      await ctx.audioWorklet.addModule('/pcm-capture-worklet.js');
      if (disposed) return null;
      const workletNode = new AudioWorkletNode(ctx, 'briand-pcm-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
      });
      const silencer = ctx.createGain();
      silencer.gain.value = 0;
      workletNode.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (disposed) return;
        const raw = event.data;
        if (raw && raw.length > 0) {
          const down = resampler.push(raw);
          if (down.length > 0) onPcm16k(down);
        }
      };
      source.connect(workletNode);
      workletNode.connect(silencer);
      silencer.connect(ctx.destination);
      return {
        dispose() {
          if (disposed) return;
          disposed = true;
          workletNode.port.onmessage = null;
          resampler.reset();
          try {
            source.disconnect(workletNode);
          } catch {}
          try {
            workletNode.disconnect();
          } catch {}
          try {
            silencer.disconnect();
          } catch {}
        },
      };
    } catch {
      // Fall through to ScriptProcessorNode fallback below.
    }
  }

  // Path 2: Legacy ScriptProcessorNode piped into a zero-gain node (zero audio feedback)
  if (typeof ctx.createScriptProcessor === 'function' && typeof ctx.createGain === 'function') {
    try {
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const silencer = ctx.createGain();
      silencer.gain.value = 0;
      processor.onaudioprocess = (event: AudioProcessingEvent) => {
        if (disposed) return;
        const input = event.inputBuffer?.getChannelData?.(0);
        if (input && input.length > 0) {
          const down = resampler.push(input);
          if (down.length > 0) onPcm16k(down);
        }
      };
      source.connect(processor);
      processor.connect(silencer);
      silencer.connect(ctx.destination);
      return {
        dispose() {
          if (disposed) return;
          disposed = true;
          processor.onaudioprocess = null;
          resampler.reset();
          try {
            source.disconnect(processor);
          } catch {}
          try {
            processor.disconnect();
          } catch {}
          try {
            silencer.disconnect();
          } catch {}
        },
      };
    } catch {
      return null;
    }
  }

  return null;
}

export type StreamTranscribeFn = (
  audio: CapturedVoiceAudio,
  signal: AbortSignal,
  options?: { replace?: boolean },
) => Promise<string>;

export interface LiveSpeechTranscriberOptions {
  transcribe: StreamTranscribeFn;
  onPartial: (fullText: string) => void;
  /** Interval between incremental STT requests while speaking (default 1200 ms). */
  chunkIntervalMs?: number;
  /** Brief breath pause that triggers a full-window refinement without freezing/pruning audio (default 500 ms). */
  clausePauseMs?: number;
  /** Maximum active window before committing a long-monologue prefix (default 20000 ms). */
  maxWindowMs?: number;
}

/** Full-context sliding-window 16 kHz WAV streamer for HTTP STT backends (e.g. OpenRouter Voxtral).
 * Keeps full utterance audio from sample 0 up to 20s so every live update self-corrects cleanly
 * with full acoustic & linguistic context, only rolling a prefix on long monologues (>20s). */
export class LiveSpeechTranscriber {
  private readonly chunkIntervalMs: number;
  private readonly pauseRefineMs: number;
  private readonly maxWindowSamples: number;

  private chunks: Array<{ start: number; data: Float32Array }> = [];
  private totalSamples = 0;
  private windowStartSample = 0;
  private lastVoiceSample = 0;
  private lastVoiceAtMs = 0;
  private lastRequestAtMs = 0;
  private lastTranscribedEndSample = 0;
  private committedText = '';
  private liveWindowText = '';
  private activeSpeech = false;
  private finalizing = false;
  private disposed = false;
  private generation = 0;
  private inFlight: {
    gen: number;
    controller: AbortController;
    endSample: number;
    promise: Promise<void>;
  } | null = null;
  private finalizeController: AbortController | null = null;

  constructor(private readonly options: LiveSpeechTranscriberOptions) {
    this.chunkIntervalMs = options.chunkIntervalMs ?? DEFAULT_CHUNK_INTERVAL_MS;
    this.pauseRefineMs = options.clausePauseMs ?? DEFAULT_PAUSE_REFINE_MS;
    this.maxWindowSamples = Math.round(((options.maxWindowMs ?? DEFAULT_MAX_WINDOW_MS) / 1000) * STREAM_SAMPLE_RATE);
  }

  get currentText(): string {
    return joinTranscriptParts(this.committedText, this.liveWindowText);
  }

  get hasAudio(): boolean {
    return this.totalSamples > 0;
  }

  get hasSpeech(): boolean {
    return this.lastVoiceSample > 0;
  }

  /** Append 16 kHz mono PCM samples from the live mic tap. */
  pushSamples(samples: Float32Array, isSpeech: boolean, nowMs = Date.now()): void {
    if (this.disposed || this.finalizing || !samples.length) return;
    if (this.totalSamples + samples.length > MAX_TOTAL_STREAM_SAMPLES) return;

    const start = this.totalSamples;
    this.chunks.push({ start, data: samples });
    this.totalSamples += samples.length;
    this.activeSpeech = isSpeech;
    if (isSpeech) {
      this.lastVoiceSample = this.totalSamples;
      this.lastVoiceAtMs = nowMs;
    }

    this.maybeDispatchPartial(nowMs);
  }

  /** Periodic tick (e.g. from VAD rAF) so brief-pause refinements fire promptly. */
  tick(isSpeech: boolean, nowMs = Date.now()): void {
    if (this.disposed || this.finalizing) return;
    this.activeSpeech = isSpeech;
    if (isSpeech && this.totalSamples > 0) {
      this.lastVoiceSample = this.totalSamples;
      this.lastVoiceAtMs = nowMs;
    }
    this.maybeDispatchPartial(nowMs);
  }

  private sliceWindow(fromSample: number, toSample: number): Float32Array {
    const start = Math.max(0, fromSample);
    const end = Math.min(this.totalSamples, toSample);
    const length = Math.max(0, end - start);
    if (!length) return new Float32Array(0);
    const out = new Float32Array(length);
    for (const chunk of this.chunks) {
      const chunkEnd = chunk.start + chunk.data.length;
      if (chunkEnd <= start) continue;
      if (chunk.start >= end) break;
      const copyStart = Math.max(start, chunk.start);
      const copyEnd = Math.min(end, chunkEnd);
      out.set(chunk.data.subarray(copyStart - chunk.start, copyEnd - chunk.start), copyStart - start);
    }
    return out;
  }

  private pruneBefore(sampleIndex: number): void {
    while (this.chunks.length > 0) {
      const first = this.chunks[0];
      if (first.start + first.data.length <= sampleIndex) {
        this.chunks.shift();
      } else {
        break;
      }
    }
  }

  private encodeSlice(fromSample: number, toSample: number): CapturedVoiceAudio | null {
    const pcm = this.sliceWindow(fromSample, toSample);
    if (pcm.length < Math.round(STREAM_SAMPLE_RATE * 0.25)) return null;
    let peak = 0;
    for (let i = 0; i < pcm.length; i++) {
      const abs = Math.abs(pcm[i]);
      if (abs > peak) peak = abs;
    }
    if (peak < SILENCE_PEAK_THRESHOLD) return null;
    const wavBytes = encodeMonoWav16k(pcm, STREAM_SAMPLE_RATE);
    return {
      audio: bytesToBase64(wavBytes),
      format: 'wav',
      durationMs: Math.round((pcm.length / STREAM_SAMPLE_RATE) * 1000),
      bytes: wavBytes.byteLength,
    };
  }

  private maybeDispatchPartial(nowMs: number): void {
    if (this.disposed || this.finalizing || this.inFlight) return;
    const windowSamples = this.totalSamples - this.windowStartSample;
    if (windowSamples < MIN_WINDOW_SAMPLES) return;
    // Never waste STT calls on pure silence after speech already caught up
    if (this.lastVoiceSample <= this.lastTranscribedEndSample) return;

    const pauseReady = !this.activeSpeech && this.lastVoiceAtMs > 0 && nowMs - this.lastVoiceAtMs >= this.pauseRefineMs;
    const intervalReady = this.lastRequestAtMs === 0 || nowMs - this.lastRequestAtMs >= this.chunkIntervalMs;
    if (!pauseReady && !intervalReady) return;

    const reqStart = this.windowStartSample;
    const reqEnd = Math.min(this.totalSamples, reqStart + this.maxWindowSamples);
    const captured = this.encodeSlice(reqStart, reqEnd);
    if (!captured) {
      this.lastTranscribedEndSample = reqEnd;
      return;
    }

    const gen = this.generation;
    const controller = new AbortController();
    this.lastRequestAtMs = nowMs;

    const promise = (async () => {
      try {
        const raw = await this.options.transcribe(captured, controller.signal, { replace: true });
        if (this.disposed || gen !== this.generation || controller.signal.aborted) return;
        const text = raw.trim();
        this.lastTranscribedEndSample = Math.max(this.lastTranscribedEndSample, reqEnd);
        if (text) {
          this.liveWindowText = text;
          const combined = this.currentText;
          this.options.onPartial(combined);

          // Only freeze & roll the window on genuinely long monologues (>maxWindowMs, default 20s)
          // so short/medium prompts always retain full acoustic context from sample 0 and self-correct.
          const atWindowCap = reqEnd - reqStart >= this.maxWindowSamples;
          if (atWindowCap) {
            this.committedText = combined;
            this.liveWindowText = '';
            const overlap = Math.round(STREAM_SAMPLE_RATE * 0.4);
            this.windowStartSample = Math.max(this.windowStartSample, reqEnd - overlap);
            this.pruneBefore(this.windowStartSample);
          }
        }
      } catch {
        // Ignore transient mid-stream partial failures; finalize() will flush and surface fatal errors.
      } finally {
        if (this.inFlight?.controller === controller) {
          this.inFlight = null;
        }
      }
    })();

    this.inFlight = { gen, controller, endSample: reqEnd, promise };
  }

  /** Finalize the current utterance on pause or manual finish.
   * Returns in ~0 ms if a full-context partial already transcribed through the end of speech,
   * otherwise flushes the active full-context window cleanly. */
  async finalize(externalSignal?: AbortSignal): Promise<string> {
    if (this.disposed || externalSignal?.aborted) return '';
    this.finalizing = true;
    const gen = this.generation;
    const endSample = this.totalSamples;
    const tailTolerance = Math.round(STREAM_SAMPLE_RATE * 0.15);

    if (this.inFlight && this.inFlight.gen === gen) {
      if (this.inFlight.endSample >= this.lastVoiceSample - tailTolerance) {
        const flight = this.inFlight;
        const onAbortDuringInFlight = () => flight.controller.abort();
        externalSignal?.addEventListener('abort', onAbortDuringInFlight, { once: true });
        try {
          await flight.promise;
        } finally {
          externalSignal?.removeEventListener('abort', onAbortDuringInFlight);
        }
      } else {
        this.inFlight.controller.abort();
        this.inFlight = null;
      }
    }

    if (this.disposed || gen !== this.generation || externalSignal?.aborted) {
      return '';
    }

    if (this.lastTranscribedEndSample >= this.lastVoiceSample - tailTolerance && this.currentText.length > 0) {
      return this.currentText;
    }

    const flushFrom = this.windowStartSample;
    const flushTo = Math.min(endSample, flushFrom + this.maxWindowSamples * 2);
    const captured = this.encodeSlice(flushFrom, flushTo);
    if (!captured) {
      return this.currentText;
    }

    const controller = new AbortController();
    this.finalizeController?.abort();
    this.finalizeController = controller;
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    try {
      const tailText = (await this.options.transcribe(captured, controller.signal, { replace: true })).trim();
      if (this.disposed || gen !== this.generation || controller.signal.aborted) return '';
      if (tailText) {
        this.liveWindowText = tailText;
        this.lastTranscribedEndSample = flushTo;
        const combined = this.currentText;
        this.options.onPartial(combined);
        return combined;
      }
      return this.currentText;
    } finally {
      if (this.finalizeController === controller) {
        this.finalizeController = null;
      }
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /** Reset buffers and abort any in-flight partial or finalize request for the next utterance. */
  reset(): void {
    this.generation++;
    if (this.inFlight) {
      this.inFlight.controller.abort();
      this.inFlight = null;
    }
    if (this.finalizeController) {
      this.finalizeController.abort();
      this.finalizeController = null;
    }
    this.chunks = [];
    this.totalSamples = 0;
    this.windowStartSample = 0;
    this.lastVoiceSample = 0;
    this.lastVoiceAtMs = 0;
    this.lastRequestAtMs = 0;
    this.lastTranscribedEndSample = 0;
    this.committedText = '';
    this.liveWindowText = '';
    this.activeSpeech = false;
    this.finalizing = false;
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }
}
