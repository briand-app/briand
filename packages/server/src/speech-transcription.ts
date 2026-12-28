import { isRecord } from '@briand/shared/record-schema';
import { hasOnlyKeys } from './app/types.js';
import {
  maybeThrowTinfoilEntitlementError,
  TINFOIL_REALTIME_WS_GATE,
  type TinfoilEhbpTransport,
  type Usage,
} from './inference.js';

export { TINFOIL_REALTIME_WS_GATE };
import { EntitlementError } from './entitlement-ledger.js';
import { postOpenRouter, readBoundedJson, usageOf, zeroUsage } from './openrouter-http.js';
import { expandProtectedSecrets, redactProtectedSecrets } from './policy.js';

export const DEFAULT_SPEECH_MODEL = 'mistralai/voxtral-mini-transcribe-3-0';
export const MAX_SPEECH_BYTES = 6 * 1024 * 1024;
export const MAX_TRANSCRIPT_CHARS = 24_000;

const ENDPOINT = 'https://openrouter.ai/api/v1/audio/transcriptions';
const MAX_RESPONSE_BYTES = 131_072;
const FORMATS = new Set(['wav', 'webm', 'mp4', 'm4a', 'ogg', 'mp3'] as const);
const LANGUAGE_PATTERN = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

export type SpeechAudioFormat = 'wav' | 'webm' | 'mp4' | 'm4a' | 'ogg' | 'mp3';

export interface SpeechTranscriptionInput {
  audio: string;
  format: SpeechAudioFormat;
  language?: string;
}

export interface SpeechTranscriptionResult {
  text: string;
  model: string;
  durationSeconds?: number;
  usage: Usage;
}

/** Provider seam so OpenRouter can be swapped for attested Tinfoil EHBP
 * transcription without changing routes, auth, metering, or browser capture. */
export interface SpeechTranscriptionProvider {
  readonly model: string;
  transcribe(input: SpeechTranscriptionInput, options: { signal: AbortSignal }): Promise<SpeechTranscriptionResult>;
}

export class SpeechTranscriptionError extends Error {
  constructor(
    public code: 'invalid-input' | 'unsupported-media' | 'unavailable' | 'cancelled',
    public usage: Usage = zeroUsage(),
    public status = code === 'cancelled' ? 408 : code === 'unavailable' ? 503 : 400,
  ) {
    super(
      code === 'cancelled'
        ? 'Voice transcription was stopped.'
        : code === 'unavailable'
          ? 'Voice transcription is temporarily unavailable. Please try again.'
          : code === 'unsupported-media'
            ? 'Unsupported audio format. Record with wav, webm, mp4, m4a, ogg, or mp3.'
            : 'Provide a valid audio recording of at most 6 MiB.',
    );
  }
}

export function validateSpeechInput(input: SpeechTranscriptionInput): {
  bytes: Buffer;
  format: SpeechAudioFormat;
  language?: string;
} {
  if (!isRecord(input) || !hasOnlyKeys(input, ['audio', 'format', 'language'])) {
    throw new SpeechTranscriptionError('invalid-input');
  }
  if (typeof input.format !== 'string' || !FORMATS.has(input.format as SpeechAudioFormat)) {
    throw new SpeechTranscriptionError('unsupported-media');
  }
  const format = input.format as SpeechAudioFormat;
  let language: string | undefined;
  if (input.language !== undefined) {
    if (typeof input.language !== 'string') throw new SpeechTranscriptionError('invalid-input');
    const trimmed = input.language.trim();
    if (trimmed) {
      if (!LANGUAGE_PATTERN.test(trimmed)) throw new SpeechTranscriptionError('invalid-input');
      language = trimmed;
    }
  }
  const maxBase64Length = Math.ceil(MAX_SPEECH_BYTES / 3) * 4;
  if (
    typeof input.audio !== 'string' ||
    !input.audio.length ||
    input.audio.length > maxBase64Length ||
    input.audio.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(input.audio)
  ) {
    throw new SpeechTranscriptionError('invalid-input');
  }
  const bytes = Buffer.from(input.audio, 'base64');
  if (!bytes.length || bytes.length > MAX_SPEECH_BYTES || bytes.toString('base64') !== input.audio) {
    throw new SpeechTranscriptionError('invalid-input');
  }

  let matches = false;
  if (format === 'wav') {
    matches =
      bytes.length >= 44 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE';
  } else if (format === 'webm') {
    matches =
      bytes.length >= 8 &&
      bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) &&
      bytes.subarray(4, Math.min(bytes.length, 4096)).includes(Buffer.from('webm'));
  } else if (format === 'mp4' || format === 'm4a') {
    matches =
      bytes.length >= 16 &&
      bytes.toString('ascii', 4, 8) === 'ftyp' &&
      bytes.readUInt32BE(0) >= 16 &&
      bytes.readUInt32BE(0) <= bytes.length;
  } else if (format === 'ogg') {
    matches = bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'OggS';
  } else if (format === 'mp3') {
    matches =
      bytes.length >= 4 &&
      (bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0));
  }
  if (!matches) throw new SpeechTranscriptionError('invalid-input');

  return { bytes, format, ...(language ? { language } : {}) };
}

function sanitizeTranscript(raw: string, expandedSecrets: readonly string[]): string {
  const cleaned = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  const redacted = expandedSecrets.length ? redactProtectedSecrets(cleaned, expandedSecrets) : cleaned;
  return redacted.length > MAX_TRANSCRIPT_CHARS ? redacted.slice(0, MAX_TRANSCRIPT_CHARS) : redacted;
}

export interface OpenRouterSpeechTranscriberOptions {
  apiKey: string;
  model?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  protectedValues?: readonly string[];
  endpoint?: string;
}

/** Transient speech-to-text via OpenRouter's /api/v1/audio/transcriptions.
 * Audio bytes remain strictly in RAM and are never logged or persisted. */
export class OpenRouterSpeechTranscriber implements SpeechTranscriptionProvider {
  readonly model: string;
  private readonly endpoint: string;
  private readonly expandedSecrets: string[];

  constructor(private readonly options: OpenRouterSpeechTranscriberOptions) {
    this.model = options.model?.trim() || DEFAULT_SPEECH_MODEL;
    this.endpoint = options.endpoint || ENDPOINT;
    this.expandedSecrets = expandProtectedSecrets([options.apiKey, ...(options.protectedValues ?? [])]);
  }

  async transcribe(
    input: SpeechTranscriptionInput,
    { signal: userSignal }: { signal: AbortSignal },
  ): Promise<SpeechTranscriptionResult> {
    if (userSignal.aborted) throw new SpeechTranscriptionError('cancelled');
    const validated = validateSpeechInput(input);
    const signal = AbortSignal.any([userSignal, AbortSignal.timeout(this.options.timeoutMs ?? 30_000)]);
    let usage = zeroUsage();

    try {
      if (!this.options.apiKey) throw new Error('No speech transcription provider configured');
      signal.throwIfAborted();

      const providerFormat = validated.format === 'mp4' ? 'm4a' : validated.format;
      const payload: Record<string, unknown> = {
        model: this.model,
        input_audio: {
          data: input.audio,
          format: providerFormat,
        },
        ...(validated.language ? { language: validated.language.split('-')[0] } : {}),
      };

      const response = await postOpenRouter({
        endpoint: this.endpoint,
        apiKey: this.options.apiKey,
        title: 'Briand speech dictation',
        purpose: 'speech',
        body: payload,
        signal,
        fetch: this.options.fetch,
      });

      const body = await readBoundedJson(response, signal, {
        maxBytes: MAX_RESPONSE_BYTES,
        missingBodyError: () => new Error('Missing transcription response body'),
        tooLargeError: () => new Error('Oversized transcription response'),
      });
      signal.throwIfAborted();

      if (!isRecord(body)) throw new Error('Invalid transcription response');
      usage = usageOf(body.usage);
      if (!response.ok || body.error || typeof body.text !== 'string') {
        throw new Error('Transcription provider failed');
      }

      const text = sanitizeTranscript(body.text, this.expandedSecrets);
      const secondsRaw = isRecord(body.usage) ? body.usage.seconds : undefined;
      const durationSeconds =
        typeof secondsRaw === 'number' && Number.isFinite(secondsRaw) && secondsRaw >= 0 ? secondsRaw : undefined;
      const actualModel =
        typeof body.model === 'string' && body.model.trim() ? body.model.trim().slice(0, 200) : this.model;

      return {
        text,
        model: actualModel,
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
        usage,
      };
    } catch (error) {
      if (error instanceof EntitlementError || error instanceof SpeechTranscriptionError) throw error;
      throw new SpeechTranscriptionError(userSignal.aborted ? 'cancelled' : 'unavailable', usage);
    }
  }
}

const AUDIO_MIME_BY_FORMAT: Readonly<Record<SpeechAudioFormat, string>> = Object.freeze({
  wav: 'audio/wav',
  webm: 'audio/webm',
  mp4: 'audio/mp4',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  mp3: 'audio/mpeg',
});

export interface TinfoilEhbpSpeechTranscriberOptions {
  transport: TinfoilEhbpTransport;
  model?: string;
  timeoutMs?: number;
  protectedValues?: readonly (string | undefined)[] | (() => readonly (string | undefined)[]);
}

/**
 * Confidential speech-to-text over verified Tinfoil EHBP `/v1/audio/transcriptions`.
 * Live `/v1/realtime` WebSockets remain gated (see `TINFOIL_REALTIME_WS_GATE`).
 */
export class TinfoilEhbpSpeechTranscriber implements SpeechTranscriptionProvider {
  readonly model: string;
  private readonly staticExpandedSecrets: string[];
  private readonly getProtectedValues?: () => readonly (string | undefined)[];

  constructor(private readonly options: TinfoilEhbpSpeechTranscriberOptions) {
    this.model = options.model?.trim() || options.transport.models.speechTranscription;
    if (typeof options.protectedValues === 'function') {
      this.staticExpandedSecrets = [];
      this.getProtectedValues = options.protectedValues;
    } else {
      this.staticExpandedSecrets = expandProtectedSecrets(options.protectedValues ?? []);
    }
  }

  private resolveExpandedSecrets(): readonly string[] {
    return this.getProtectedValues ? expandProtectedSecrets(this.getProtectedValues()) : this.staticExpandedSecrets;
  }

  /** Explicitly fails closed: `/v1/realtime` WS is gated in confidential blind-proxy mode. */
  assertRealtimeWebSocketAllowed(): never {
    return this.options.transport.assertRealtimeWebSocketAllowed();
  }

  async transcribe(
    input: SpeechTranscriptionInput,
    { signal: userSignal }: { signal: AbortSignal },
  ): Promise<SpeechTranscriptionResult> {
    if (userSignal.aborted) throw new SpeechTranscriptionError('cancelled');
    const validated = validateSpeechInput(input);
    const signal = AbortSignal.any([userSignal, AbortSignal.timeout(this.options.timeoutMs ?? 30_000)]);
    let usage = zeroUsage();

    try {
      const form = new FormData();
      const audioBytes = new Uint8Array(validated.bytes.byteLength);
      audioBytes.set(validated.bytes);
      form.append(
        'file',
        new Blob([audioBytes], { type: AUDIO_MIME_BY_FORMAT[validated.format] }),
        `audio.${validated.format}`,
      );
      form.append('model', this.model);
      if (validated.language) {
        form.append('language', validated.language.split('-')[0]!);
      }

      const response = await this.options.transport.postFormData('/v1/audio/transcriptions', form, {
        model: this.model,
        signal,
      });
      if (!response.ok) {
        await maybeThrowTinfoilEntitlementError(response);
        await response.body?.cancel().catch(() => {});
        throw new Error('Confidential transcription failed');
      }
      const body = await readBoundedJson(response, signal, {
        maxBytes: MAX_RESPONSE_BYTES,
        missingBodyError: () => new Error('Missing transcription response body'),
        tooLargeError: () => new Error('Oversized transcription response'),
      });
      signal.throwIfAborted();

      if (!isRecord(body) || body.error || typeof body.text !== 'string') {
        throw new Error('Invalid confidential transcription response');
      }
      usage = usageOf(body.usage);
      const text = sanitizeTranscript(body.text, this.resolveExpandedSecrets());
      const secondsRaw = isRecord(body.usage) ? body.usage.seconds : undefined;
      const durationSeconds =
        typeof secondsRaw === 'number' && Number.isFinite(secondsRaw) && secondsRaw >= 0 ? secondsRaw : undefined;
      return {
        text,
        model: this.model,
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
        usage,
      };
    } catch (error) {
      if (error instanceof EntitlementError || error instanceof SpeechTranscriptionError) throw error;
      throw new SpeechTranscriptionError(userSignal.aborted ? 'cancelled' : 'unavailable', usage);
    }
  }
}
