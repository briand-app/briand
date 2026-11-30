import { getAudioContextConstructor } from './voice-capture';

const VOICE_PREF_KEY = 'briand:tts-voice:v1';
const voiceListeners = new Set<() => void>();

export function getStoredVoiceId(): string {
  try {
    return localStorage.getItem(VOICE_PREF_KEY)?.trim() || '';
  } catch {
    return '';
  }
}

export function setStoredVoiceId(voiceId: string): void {
  const cleaned = voiceId.trim();
  try {
    if (cleaned) localStorage.setItem(VOICE_PREF_KEY, cleaned);
    else localStorage.removeItem(VOICE_PREF_KEY);
  } catch {}
  for (const listener of voiceListeners) listener();
}

export function subscribeVoicePreference(listener: () => void): () => void {
  voiceListeners.add(listener);
  return () => {
    voiceListeners.delete(listener);
  };
}

/** Converts assistant Markdown replies into clean natural text suitable for TTS. */
export function markdownToSpeechText(raw: string): string {
  if (!raw || !raw.trim()) return '';
  let text = raw
    // Strip any leaked DeepSeek tool-call markup
    .replace(/<[|｜]DSML[|｜][^>]*>[\s\S]*?<\/[|｜]DSML[|｜][^>]*>/gi, ' ')
    .replace(/<[|｜]DSML[|｜][^>]*>/gi, ' ');

  const hadCodeBlock = /```[\s\S]*?```/.test(text);
  text = text
    // Replace fenced code blocks so TTS does not read raw code syntax aloud
    .replace(/```[\s\S]*?```/g, ' ')
    // Markdown images -> alt text if meaningful, else omit
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => (alt.trim() ? alt.trim() : ''))
    // Markdown links -> label only
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    // Markdown table separator lines
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, ' ')
    // Markdown table rows -> comma-separated cells
    .replace(/^\s*\|(.+)\|\s*$/gm, (_m, row: string) =>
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
    // Inline code & emphasis markers
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/_([^_\n]+)_/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    // Bare URLs -> clean hostname
    .replace(/https?:\/\/(?:www\.)?([a-z0-9.-]+\.[a-z]{2,})(?:\/[^\s),.;]*)?/gi, '$1')
    // Remove stray markdown symbols and control chars
    .replace(/[*_`~#<>]/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    // Normalize paragraph breaks to pauses and collapse whitespace
    .replace(/\r\n/g, '\n')
    .replace(/\n{2,}/g, '. ')
    .replace(/\n/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/([.!?])\.+/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!text && hadCodeBlock) {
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

/** Incremental streaming chunker fed token deltas from Briand's response so TTS
 * begins speaking on the first natural sentence boundary while generation continues. */
export class SpeechChunker {
  private buffer = '';
  private emittedCount = 0;

  push(delta: string): string[] {
    if (!delta) return [];
    this.buffer += delta;
    const out: string[] = [];

    // Wait if inside an unclosed fenced code block or incomplete markdown link
    const fenceCount = (this.buffer.match(/```/g) ?? []).length;
    if (fenceCount % 2 === 1) return out;
    if (/\[[^\]]*\]\([^)]*$/.test(this.buffer)) return out;

    const minSentenceChars = this.emittedCount === 0 ? 28 : 90;
    const clauseThreshold = this.emittedCount === 0 ? 110 : 260;
    const hardLimit = this.emittedCount === 0 ? 240 : 420;

    while (this.buffer.length >= minSentenceChars) {
      let cut = -1;
      // Look for paragraph break or sentence terminator followed by whitespace
      const sentenceRe = /(?:[.!?](?=\s)|\n{2,})/g;
      let match: RegExpExecArray | null;
      while ((match = sentenceRe.exec(this.buffer)) !== null) {
        const end = match.index + match[0].length;
        if (end >= minSentenceChars) {
          cut = end;
          if (this.emittedCount === 0 || end >= 140) break;
        }
      }

      if (cut < 0 && this.buffer.length >= clauseThreshold) {
        const clauseRe = /[,;:—–](?=\s)/g;
        while ((match = clauseRe.exec(this.buffer)) !== null) {
          const end = match.index + match[0].length;
          if (end >= clauseThreshold) {
            cut = end;
            break;
          }
        }
      }

      if (cut < 0 && this.buffer.length >= hardLimit) {
        const space = this.buffer.lastIndexOf(' ', hardLimit);
        cut = space >= 40 ? space : hardLimit;
      }

      if (cut < 0) break;
      const rawPiece = this.buffer.slice(0, cut);
      this.buffer = this.buffer.slice(cut);
      const clean = markdownToSpeechText(rawPiece);
      if (clean) {
        out.push(clean);
        this.emittedCount++;
      }
    }

    return out;
  }

  flush(): string[] {
    const rest = this.buffer;
    this.buffer = '';
    if (!rest.trim()) return [];
    const pieces = splitSpeechChunks(rest, 420);
    this.emittedCount += pieces.length;
    return pieces;
  }

  reset(): void {
    this.buffer = '';
    this.emittedCount = 0;
  }
}

export type SpeechPlayerState = 'idle' | 'buffering' | 'speaking';

export interface SpeechPlayerOptions {
  synthesize: (text: string, signal: AbortSignal) => Promise<{ audio: ArrayBuffer; contentType: string }>;
  onStateChange?: (state: SpeechPlayerState) => void;
  onError?: (error: unknown) => void;
  onComplete?: () => void;
}

interface QueuedChunk {
  text: string;
  controller?: AbortController;
  promise?: Promise<{ audio: ArrayBuffer; contentType: string }>;
}

/** Ordered, 1-ahead-prefetched streaming audio queue with iOS/mobile AudioContext
 * unlock, live output level metering, and instant barge-in cancellation. */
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

  constructor(private readonly options: SpeechPlayerOptions) {}

  getState(): SpeechPlayerState {
    return this.state;
  }

  private setState(next: SpeechPlayerState): void {
    if (this.state === next) return;
    this.state = next;
    this.options.onStateChange?.(next);
  }

  /** Call synchronously inside a user tap/click so iOS Safari and mobile Chrome
   * permit subsequent async TTS playback without autoplay errors. */
  unlock(): void {
    const AudioCtx = getAudioContextConstructor();
    if (!AudioCtx) return;
    try {
      if (!this.ctx || this.ctx.state === 'closed') {
        const ctx = new AudioCtx();
        this.ctx = ctx;
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.65;
        analyser.connect(ctx.destination);
        this.analyser = analyser;
        this.analyserData = new Uint8Array(new ArrayBuffer(analyser.fftSize));
      }
      if (this.ctx.state === 'suspended') {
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

  enqueue(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.queueFinished = false;
    this.queue.push({ text: trimmed });
    this.prefetchAhead();
    if (!this.draining) {
      void this.drain();
    }
  }

  finishQueue(): void {
    this.queueFinished = true;
    if (!this.draining && this.queue.length === 0) {
      this.setState('idle');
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
        item.promise = this.options.synthesize(item.text, controller.signal);
        // Prevent unhandled rejections if stop() cancels before drain awaits
        void item.promise.catch(() => {});
      }
    }
  }

  private async playBuffer(audio: ArrayBuffer, contentType: string, gen: number): Promise<void> {
    if (gen !== this.generation) return;

    if (this.ctx && this.ctx.state !== 'closed' && typeof this.ctx.decodeAudioData === 'function') {
      try {
        if (this.ctx.state === 'suspended') {
          await this.ctx.resume().catch(() => {});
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
          this.setState('speaking');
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
      this.setState('speaking');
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
    try {
      while (gen === this.generation && this.queue.length > 0) {
        this.prefetchAhead();
        const item = this.queue[0];
        if (this.state === 'idle') this.setState('buffering');
        let result: { audio: ArrayBuffer; contentType: string };
        try {
          result = await item.promise!;
        } catch (error) {
          if (gen !== this.generation) return;
          this.stop();
          this.options.onError?.(error);
          return;
        }
        if (gen !== this.generation) return;
        this.queue.shift();
        // Immediately kick prefetch for the next chunk while this chunk plays
        this.prefetchAhead();
        try {
          await this.playBuffer(result.audio, result.contentType, gen);
        } catch (error) {
          if (gen !== this.generation) return;
          this.stop();
          this.options.onError?.(error);
          return;
        }
      }
      if (gen === this.generation) {
        this.draining = false;
        if (this.queue.length > 0) {
          void this.drain();
          return;
        }
        this.setState('idle');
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
    this.setState('idle');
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
