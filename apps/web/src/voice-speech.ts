import { useSyncExternalStore } from 'react';
import { stripDsmlMarkup } from '@briand/shared/dsml';
import { getAudioContextConstructor } from './voice-capture';

const VOICE_PREF_KEY = 'briand:tts-voice:v1';

function readVoicePref(): string {
  try {
    return typeof localStorage !== 'undefined' ? (localStorage.getItem(VOICE_PREF_KEY) ?? '').trim() : '';
  } catch {
    return '';
  }
}

function writeVoicePref(value: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (value === null) localStorage.removeItem(VOICE_PREF_KEY);
    else localStorage.setItem(VOICE_PREF_KEY, value);
  } catch {
    /* ignore private mode / storage failures */
  }
}

let voicePrefSnapshot = readVoicePref();
const voicePrefListeners = new Set<() => void>();
const subscribeVoicePref = (listener: () => void) => {
  voicePrefListeners.add(listener);
  return () => {
    voicePrefListeners.delete(listener);
  };
};
const getVoicePrefSnapshot = () => voicePrefSnapshot;
let primedAudioContext: AudioContext | undefined;

/** Call synchronously inside a user tap/click before opening Voice Mode so iOS
 * Safari and mobile Chrome unlock Web Audio within the real user gesture. */
export function primeSpeechAudio(): void {
  const AudioCtx = getAudioContextConstructor();
  if (!AudioCtx) return;
  try {
    if (!primedAudioContext || primedAudioContext.state === 'closed') {
      primedAudioContext = new AudioCtx();
    }
    if ((primedAudioContext.state as string) !== 'running') {
      void primedAudioContext.resume().catch(() => {});
    }
    const silent = primedAudioContext.createBuffer(1, 1, 22050);
    const src = primedAudioContext.createBufferSource();
    src.buffer = silent;
    src.connect(primedAudioContext.destination);
    src.start(0);
  } catch {
    primedAudioContext = undefined;
  }
}

function takePrimedAudioContext(): AudioContext | undefined {
  const ctx = primedAudioContext;
  primedAudioContext = undefined;
  if (!ctx || ctx.state === 'closed') return undefined;
  return ctx;
}

export function useStoredVoiceId(): string {
  return useSyncExternalStore(subscribeVoicePref, getVoicePrefSnapshot);
}

export function setStoredVoiceId(voiceId: string): void {
  const cleaned = voiceId.trim();
  writeVoicePref(cleaned || null);
  voicePrefSnapshot = readVoicePref();
  for (const listener of voicePrefListeners) listener();
}

/** Converts assistant Markdown replies into clean natural text suitable for TTS. */
export function markdownToSpeechText(raw: string, options?: { fallbackForCodeOnly?: boolean }): string {
  if (!raw || !raw.trim()) return '';
  let text = stripDsmlMarkup(raw);

  const hadCodeBlock = /```[\s\S]*?```/.test(text);
  text = text
    // Replace fenced code blocks so TTS does not read raw code syntax aloud
    .replace(/```[\s\S]*?```/g, ' ')
    // Line break tags inside markdown tables
    .replace(/<br\s*\/?>/gi, ' ')
    // Markdown images -> alt text if meaningful, else omit
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => (alt.trim() ? alt.trim() : ''))
    // Markdown links -> label only
    .replace(/\[([^\]]+)\]\(([^)\s]+(?:\([^)]*\)[^)\s]*)*)\)/g, '$1')
    // Markdown table separator lines
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, ' ')
    // Markdown table rows -> comma-separated cells
    .replace(
      /^\s*\|(.+)\|\s*$/gm,
      (_m, row: string) =>
        row
          .split('|')
          .map(cell => cell.trim())
          .filter(Boolean)
          .join(', ') + '.',
    )
    // Headings, blockquotes, list markers, horizontal rules
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^\s*[-*_]{3,}\s*$/gm, ' ')
    // Inline code & emphasis markers (preserve snake_case identifiers)
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[^\w])__([^_]+)__(?!\w)/g, '$1$2')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1$2')
    .replace(/~~([^~]+)~~/g, '$1')
    // Bare URLs -> clean hostname
    .replace(/https?:\/\/(?:www\.)?([a-z0-9.-]+\.[a-z]{2,})(?:\/[^\s),.;]*)?/gi, '$1')
    // Remove stray markdown symbols and control chars
    .replace(/[*`~#<>]/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    // Normalize paragraph breaks to pauses without doubling punctuation
    .replace(/\r\n/g, '\n')
    .replace(/([.!?,;:])\s*\n{2,}/g, '$1 ')
    .replace(/\n{2,}/g, '. ')
    .replace(/\n/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/([.!?])\.+/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!text && hadCodeBlock && options?.fallbackForCodeOnly !== false) {
    return 'I put the code in the chat for you.';
  }
  return text;
}

/** Splits a full message into bounded TTS chunks on sentence boundaries. */
export function splitSpeechChunks(rawMarkdown: string, maxChunkChars = 420): string[] {
  const clean = markdownToSpeechText(rawMarkdown);
  if (!clean) return [];
  const chunks: string[] = [];
  let remaining = clean;
  while (remaining.length > maxChunkChars) {
    const window = remaining.slice(0, maxChunkChars);
    let cut = -1;
    // Prefer sentence boundary near the end of the window
    const sentenceMatches = [...window.matchAll(/[.!?](?:\s+|$)/g)];
    if (sentenceMatches.length) {
      const last = sentenceMatches[sentenceMatches.length - 1];
      if (last.index !== undefined && last.index >= 40) {
        cut = last.index + 1;
      }
    }
    if (cut < 0) {
      const clauseMatches = [...window.matchAll(/[,;:—–](?:\s+|$)/g)];
      if (clauseMatches.length) {
        const last = clauseMatches[clauseMatches.length - 1];
        if (last.index !== undefined && last.index >= 80) {
          cut = last.index + 1;
        }
      }
    }
    if (cut < 0) {
      const space = window.lastIndexOf(' ');
      cut = space >= 40 ? space : maxChunkChars;
    }
    const piece = remaining.slice(0, cut).trim();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function isInsideMarkdownLink(text: string): boolean {
  const openBracket = text.lastIndexOf('[');
  if (openBracket < 0) return false;
  const tail = text.slice(openBracket);
  return !/^\[[^\]]*\]\([^)]*\)/.test(tail);
}

/** Incremental streaming chunker fed token deltas from Briand's response so TTS
 * begins speaking on the first natural sentence boundary while generation continues. */
export class SpeechChunker {
  private buffer = '';
  private emittedCount = 0;
  private sawCodeBlock = false;

  push(delta: string): string[] {
    if (!delta) return [];
    this.buffer += delta;
    // Strip closed fenced code blocks immediately so boundaries never slice inside code
    if (/```[\s\S]*?```/.test(this.buffer)) {
      this.sawCodeBlock = true;
      this.buffer = this.buffer.replace(/```[\s\S]*?```/g, ' ');
    }
    const out: string[] = [];

    // Wait if inside an unclosed fenced code block or incomplete markdown link
    if (this.buffer.includes('```')) return out;
    if (/\[[^\]]*\]\([^)]*$/.test(this.buffer)) return out;

    while (true) {
      const minSentenceChars = this.emittedCount === 0 ? 28 : 90;
      const clauseThreshold = this.emittedCount === 0 ? 110 : 260;
      const hardLimit = this.emittedCount === 0 ? 240 : 420;
      if (this.buffer.length < minSentenceChars) break;

      // Bound all boundary scanning strictly to `hardLimit` so chunks never exceed TTS caps
      const window = this.buffer.slice(0, hardLimit);
      let cut = -1;
      const sentenceRe = /(?:[.!?](?=\s)|\n{2,})/g;
      let match: RegExpExecArray | null;
      while ((match = sentenceRe.exec(window)) !== null) {
        const end = match.index + match[0].length;
        if (end < minSentenceChars) continue;
        const candidate = window.slice(0, end);
        // Never slice right after a numbered list prefix like "1." or inside an unclosed markdown link
        if (match[0] === '.' && /(?:^|\n)\s*\d+\.$/.test(candidate)) continue;
        if (isInsideMarkdownLink(candidate)) continue;
        cut = end;
        if (this.emittedCount === 0 || end >= 140) break;
      }

      if (cut < 0 && this.buffer.length >= clauseThreshold) {
        const clauseRe = /[,;:—–](?=\s)/g;
        while ((match = clauseRe.exec(window)) !== null) {
          const end = match.index + match[0].length;
          if (end < clauseThreshold) continue;
          if (isInsideMarkdownLink(window.slice(0, end))) continue;
          cut = end;
          break;
        }
      }

      if (cut < 0 && this.buffer.length >= hardLimit) {
        const space = window.lastIndexOf(' ');
        cut = space >= 40 ? space : hardLimit;
      }

      if (cut < 0) break;
      const rawPiece = this.buffer.slice(0, cut);
      this.buffer = this.buffer.slice(cut);
      const clean = markdownToSpeechText(rawPiece, { fallbackForCodeOnly: false });
      if (clean) {
        const bounded = clean.length > 420 ? splitSpeechChunks(clean, 420) : [clean];
        for (const piece of bounded) {
          out.push(piece);
          this.emittedCount++;
        }
      }
    }

    return out;
  }

  flush(): string[] {
    const rest = this.buffer;
    this.buffer = '';
    const pieces = rest.trim() ? splitSpeechChunks(rest, 420) : [];
    if (!pieces.length && this.emittedCount === 0 && this.sawCodeBlock) {
      this.emittedCount++;
      return ['I put the code in the chat for you.'];
    }
    this.emittedCount += pieces.length;
    return pieces;
  }

  reset(): void {
    this.buffer = '';
    this.emittedCount = 0;
    this.sawCodeBlock = false;
  }
}

export type SpeechPlayerState = 'idle' | 'buffering' | 'speaking';
export type SpeechChunkKind = 'ack' | 'answer';

export interface SpeechPlayerOptions {
  synthesize: (
    text: string,
    signal: AbortSignal,
    kind: SpeechChunkKind,
  ) => Promise<{ audio: ArrayBuffer; contentType: string }>;
  onStateChange?: (state: SpeechPlayerState, kind: SpeechChunkKind) => void;
  onError?: (error: unknown, kind: SpeechChunkKind) => void;
  onComplete?: () => void;
}

interface QueuedChunk {
  text: string;
  kind: SpeechChunkKind;
  dropped?: boolean;
  controller?: AbortController;
  promise?: Promise<{ audio: ArrayBuffer; contentType: string }>;
}

/** Ordered, 1-ahead-prefetched streaming audio queue with iOS/mobile AudioContext
 * unlock, live output level metering, ack/answer handoff, and instant barge-in cancellation. */
export class SpeechPlayer {
  private ctx?: AudioContext;
  private analyser?: AnalyserNode;
  private analyserData?: Uint8Array<ArrayBuffer>;
  private activeSource?: { node: AudioBufferSourceNode; abort: () => void };
  private activeHtmlAudio?: { audio: HTMLAudioElement; url: string; abort: () => void };
  private queue: QueuedChunk[] = [];
  private generation = 0;
  private draining = false;
  private queueFinished = false;
  private state: SpeechPlayerState = 'idle';
  private stateKind: SpeechChunkKind = 'answer';

  constructor(private readonly options: SpeechPlayerOptions) {}

  getState(): SpeechPlayerState {
    return this.state;
  }

  getAudioContext(): AudioContext | undefined {
    return this.ctx && this.ctx.state !== 'closed' ? this.ctx : undefined;
  }

  private setState(next: SpeechPlayerState, kind: SpeechChunkKind = this.stateKind): void {
    if (this.state === next && this.stateKind === kind) return;
    this.state = next;
    this.stateKind = kind;
    this.options.onStateChange?.(next, kind);
  }

  /** Call synchronously inside a user tap/click so iOS Safari and mobile Chrome
   * permit subsequent async TTS playback without autoplay errors. */
  unlock(): void {
    const AudioCtx = getAudioContextConstructor();
    if (!AudioCtx) return;
    try {
      if (!this.ctx || this.ctx.state === 'closed') {
        const ctx = takePrimedAudioContext() ?? new AudioCtx();
        this.ctx = ctx;
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.65;
        analyser.connect(ctx.destination);
        this.analyser = analyser;
        this.analyserData = new Uint8Array(new ArrayBuffer(analyser.fftSize));
      }
      if ((this.ctx.state as string) !== 'running') {
        void this.ctx.resume().catch(() => {});
      }
      // Play a 1-sample silent buffer to unlock iOS WebKit audio session cleanly.
      const silent = this.ctx.createBuffer(1, 1, 22050);
      const src = this.ctx.createBufferSource();
      src.buffer = silent;
      src.connect(this.ctx.destination);
      src.start(0);
    } catch {
      // Fall back cleanly to HTMLAudioElement if Web Audio is restricted.
    }
  }

  /** Returns normalized [0..1] live speech output level for animating the orb. */
  getOutputLevel(): number {
    if (this.state !== 'speaking' || !this.analyser || !this.analyserData) return 0;
    try {
      this.analyser.getByteTimeDomainData(this.analyserData);
      let sumSq = 0;
      for (let i = 0; i < this.analyserData.length; i++) {
        const sample = (this.analyserData[i] - 128) / 128;
        sumSq += sample * sample;
      }
      const rms = Math.sqrt(sumSq / this.analyserData.length);
      return Math.min(1, Math.pow(Math.min(1, rms * 4.8), 0.72));
    } catch {
      return 0;
    }
  }

  enqueue(text: string, kind: SpeechChunkKind = 'answer'): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (kind === 'answer') this.queueFinished = false;
    this.queue.push({ text: trimmed, kind });
    this.prefetchAhead();
    if (!this.draining) {
      void this.drain();
    }
  }

  /** Cancel any queued acknowledgements that haven't started playing yet,
   * while allowing an already-playing short acknowledgement to finish cleanly
   * as answer chunk #1 prefetches in parallel for a gapless handoff. */
  dropPendingAcks(): void {
    let i = 0;
    while (i < this.queue.length) {
      const item = this.queue[i];
      if (item.kind === 'ack') {
        item.dropped = true;
        item.controller?.abort();
        this.queue.splice(i, 1);
      } else {
        i++;
      }
    }
  }

  finishQueue(): void {
    this.queueFinished = true;
    if (!this.draining && this.queue.length === 0) {
      this.setState('idle', 'answer');
      this.options.onComplete?.();
    }
  }

  private prefetchAhead(): void {
    // Prefetch current item + 1 item ahead for gapless playback (matches server's 2-slot cap)
    const count = Math.min(2, this.queue.length);
    for (let i = 0; i < count; i++) {
      const item = this.queue[i];
      if (!item.promise) {
        const controller = new AbortController();
        item.controller = controller;
        item.promise = this.options.synthesize(item.text, controller.signal, item.kind);
        // Prevent unhandled rejections if stop() or dropPendingAcks() cancels before drain awaits
        void item.promise.catch(() => {});
      }
    }
  }

  private async playBuffer(audio: ArrayBuffer, contentType: string, gen: number, kind: SpeechChunkKind): Promise<void> {
    if (gen !== this.generation) return;

    if (this.ctx && this.ctx.state !== 'closed' && typeof this.ctx.decodeAudioData === 'function') {
      try {
        if ((this.ctx.state as string) !== 'running') {
          await Promise.race([
            this.ctx.resume().catch(() => {}),
            new Promise<void>(resolve => setTimeout(resolve, 500)),
          ]);
        }
        if (gen !== this.generation) return;
        if ((this.ctx.state as string) !== 'running') {
          throw new Error('AudioContext is not running');
        }
        const decoded = await this.ctx.decodeAudioData(audio.slice(0));
        if (gen !== this.generation) return;
        await new Promise<void>((resolve, reject) => {
          const ctx = this.ctx;
          if (!ctx || gen !== this.generation) {
            resolve();
            return;
          }
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            source.onended = null;
            if (this.activeSource?.node === source) this.activeSource = undefined;
            resolve();
          };
          const source = ctx.createBufferSource();
          source.buffer = decoded;
          source.connect(this.analyser ?? ctx.destination);
          this.activeSource = {
            node: source,
            abort: () => {
              try {
                source.stop();
              } catch {}
              finish();
            },
          };
          this.setState('speaking', kind);
          source.onended = finish;
          try {
            source.start(0);
          } catch (err) {
            if (!settled) {
              settled = true;
              source.onended = null;
              if (this.activeSource?.node === source) this.activeSource = undefined;
              reject(err);
            }
          }
        });
        return;
      } catch {
        if (gen !== this.generation) return;
        // Fall through to HTMLAudioElement fallback below.
      }
    }

    if (typeof Audio === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      return;
    }

    const blob = new Blob([audio], { type: contentType || 'audio/mpeg' });
    const url = URL.createObjectURL(blob);
    const el = new Audio(url);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        el.onended = null;
        el.onerror = null;
        try {
          el.pause();
          el.src = '';
        } catch {}
        URL.revokeObjectURL(url);
        if (this.activeHtmlAudio?.audio === el) this.activeHtmlAudio = undefined;
      };
      this.activeHtmlAudio = {
        audio: el,
        url,
        abort: () => {
          cleanup();
          resolve();
        },
      };
      el.onended = () => {
        cleanup();
        resolve();
      };
      el.onerror = () => {
        cleanup();
        reject(new Error('Could not play voice audio in this browser.'));
      };
      this.setState('speaking', kind);
      void el.play().catch(err => {
        cleanup();
        reject(err);
      });
    });
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    const gen = this.generation;
    let lastKind: SpeechChunkKind = 'answer';
    try {
      while (gen === this.generation && this.queue.length > 0) {
        this.prefetchAhead();
        const item = this.queue[0];
        lastKind = item.kind;
        if (this.state === 'idle') this.setState('buffering', item.kind);
        let result: { audio: ArrayBuffer; contentType: string };
        try {
          result = await item.promise!;
        } catch (error) {
          if (gen !== this.generation) return;
          if (item.dropped) continue;
          if (item.kind === 'ack') {
            const idx = this.queue.indexOf(item);
            if (idx >= 0) this.queue.splice(idx, 1);
            continue;
          }
          this.stop();
          this.options.onError?.(error, item.kind);
          return;
        }
        if (gen !== this.generation) return;
        if (item.dropped) continue;
        const idx = this.queue.indexOf(item);
        if (idx >= 0) this.queue.splice(idx, 1);
        // Immediately kick prefetch for the next chunk while this chunk plays
        this.prefetchAhead();
        try {
          await this.playBuffer(result.audio, result.contentType, gen, item.kind);
        } catch (error) {
          if (gen !== this.generation) return;
          if (item.kind === 'ack') continue;
          this.stop();
          this.options.onError?.(error, item.kind);
          return;
        }
      }
      if (gen === this.generation) {
        this.draining = false;
        if (this.queue.length > 0) {
          void this.drain();
          return;
        }
        this.setState('idle', lastKind);
        if (this.queueFinished) {
          this.queueFinished = false;
          this.options.onComplete?.();
        }
      }
    } finally {
      if (gen === this.generation && this.draining) {
        this.draining = false;
      }
    }
  }

  stop(): void {
    this.generation++;
    this.queueFinished = false;
    this.draining = false;
    const pending = this.queue.splice(0);
    for (const item of pending) {
      item.dropped = true;
      item.controller?.abort();
    }
    if (this.activeSource) {
      const current = this.activeSource;
      this.activeSource = undefined;
      current.abort();
    }
    if (this.activeHtmlAudio) {
      const current = this.activeHtmlAudio;
      this.activeHtmlAudio = undefined;
      current.abort();
    }
    this.setState('idle', 'answer');
  }

  dispose(): void {
    this.stop();
    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = undefined;
      this.analyser = undefined;
      this.analyserData = undefined;
      void ctx.close().catch(() => {});
    }
  }
}

/** Gentle, non-abrasive Web Audio ambient thinking cue (warm low-passed felt fifths)
 * that delays onset briefly so quick replies stay silent and fades cleanly on stop. */
export class ThinkingSoundCue {
  private timer?: ReturnType<typeof setTimeout>;
  private active = false;
  private step = 0;
  private activeNodes: Array<() => void> = [];

  constructor(private readonly getAudioContext: () => AudioContext | undefined) {}

  start(delayMs = 550): void {
    if (this.active) return;
    this.active = true;
    this.step = 0;
    this.timer = setTimeout(() => this.pulse(), delayMs);
  }

  private pulse(): void {
    if (!this.active) return;
    const ctx = this.getAudioContext();
    if (
      ctx &&
      (ctx.state as string) === 'running' &&
      typeof ctx.createOscillator === 'function' &&
      typeof ctx.createGain === 'function'
    ) {
      try {
        const now = ctx.currentTime;
        // Soft alternating low-register fifths (C4+G4, D4+A4) through a warm 900 Hz low-pass filter
        const freqs = this.step % 2 === 0 ? [261.63, 392.0] : [293.66, 440.0];
        this.step++;

        const master = ctx.createGain();
        master.gain.setValueAtTime(0.0001, now);
        master.gain.linearRampToValueAtTime(0.036, now + 0.14);
        master.gain.exponentialRampToValueAtTime(0.0001, now + 0.92);

        if (typeof ctx.createBiquadFilter === 'function') {
          const filter = ctx.createBiquadFilter();
          filter.type = 'lowpass';
          filter.frequency.setValueAtTime(900, now);
          master.connect(filter);
          filter.connect(ctx.destination);
        } else {
          master.connect(ctx.destination);
        }

        const oscs: OscillatorNode[] = [];
        for (let i = 0; i < freqs.length; i++) {
          const osc = ctx.createOscillator();
          const voiceGain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(freqs[i], now);
          voiceGain.gain.setValueAtTime(i === 0 ? 1 : 0.45, now);
          osc.connect(voiceGain);
          voiceGain.connect(master);
          osc.start(now);
          osc.stop(now + 0.96);
          oscs.push(osc);
        }

        const stopNode = () => {
          try {
            const t = ctx.currentTime;
            master.gain.cancelScheduledValues(t);
            const currentGain = Number.isFinite(master.gain.value) ? master.gain.value : 0.036;
            master.gain.setValueAtTime(Math.max(0.0001, currentGain), t);
            master.gain.exponentialRampToValueAtTime(0.0001, t + 0.1);
            for (const osc of oscs) {
              try {
                osc.stop(t + 0.12);
              } catch {}
            }
          } catch {}
        };
        this.activeNodes.push(stopNode);
        oscs[0].onended = () => {
          this.activeNodes = this.activeNodes.filter(item => item !== stopNode);
        };
      } catch {
        // Never disrupt Voice Mode if oscillators are unsupported
      }
    }
    if (this.active) {
      this.timer = setTimeout(() => this.pulse(), 2100);
    }
  }

  stop(): void {
    this.active = false;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const nodes = this.activeNodes.splice(0);
    for (const stopNode of nodes) stopNode();
  }
}
