export const TINFOIL_PRICING_VERSION = '2027-01-01.v1';

/** Per-request settlement circuit breaker ($2.50 = 2,500,000 micro-USD). */
export const MAX_TINFOIL_SETTLE_MICRO_USD = 2_500_000;

export type TinfoilMeterCostSource = 'usage_calculated' | 'estimated';

export interface TinfoilCostResult {
  actualMicroUsd: number;
  costSource: TinfoilMeterCostSource;
}

export interface TinfoilModelRate {
  readonly inputPer1MTokensMicroUsd: number;
  readonly outputPer1MTokensMicroUsd: number;
  readonly cachedInputPer1MTokensMicroUsd?: number;
}

export interface TinfoilTokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedPromptTokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

/** Fallback rate for uncatalogued models: $0.60 input / $1.50 output per 1M tokens. */
export const TINFOIL_UNCATALOGUED_MODEL_RATE: Readonly<TinfoilModelRate> = Object.freeze({
  inputPer1MTokensMicroUsd: 600_000,
  outputPer1MTokensMicroUsd: 1_500_000,
});

/**
 * Versioned Tinfoil per-model token rates in micro-USD per 1,000,000 tokens
 * (`$1.00 = 1_000_000 micro-USD`). Computed inside attested TDX RAM from
 * decrypted EHBP responses so `private-api` never sees prompts or model names.
 */
export const TINFOIL_MODEL_RATES: Readonly<Record<string, Readonly<TinfoilModelRate>>> = Object.freeze({
  'deepseek-v4-1-flash-1214': Object.freeze({
    inputPer1MTokensMicroUsd: 280_000,
    outputPer1MTokensMicroUsd: 420_000,
    cachedInputPer1MTokensMicroUsd: 70_000,
  }),
  'deepseek-v4-1-flash': Object.freeze({
    inputPer1MTokensMicroUsd: 280_000,
    outputPer1MTokensMicroUsd: 420_000,
    cachedInputPer1MTokensMicroUsd: 70_000,
  }),
  'inkling-2-small': Object.freeze({
    inputPer1MTokensMicroUsd: 400_000,
    outputPer1MTokensMicroUsd: 1_200_000,
    cachedInputPer1MTokensMicroUsd: 100_000,
  }),
  'gpt-oss-safeguard-120b': Object.freeze({
    inputPer1MTokensMicroUsd: 150_000,
    outputPer1MTokensMicroUsd: 600_000,
  }),
  'gpt-oss-120b': Object.freeze({
    inputPer1MTokensMicroUsd: 150_000,
    outputPer1MTokensMicroUsd: 600_000,
  }),
  'gemma4-31b': Object.freeze({
    inputPer1MTokensMicroUsd: 200_000,
    outputPer1MTokensMicroUsd: 600_000,
  }),
  'kimi-k3-1-pro': Object.freeze({
    inputPer1MTokensMicroUsd: 600_000,
    outputPer1MTokensMicroUsd: 2_500_000,
    cachedInputPer1MTokensMicroUsd: 150_000,
  }),
  'glm-5-3': Object.freeze({
    inputPer1MTokensMicroUsd: 500_000,
    outputPer1MTokensMicroUsd: 2_000_000,
    cachedInputPer1MTokensMicroUsd: 125_000,
  }),
  'llama3-3-70b': Object.freeze({
    inputPer1MTokensMicroUsd: 350_000,
    outputPer1MTokensMicroUsd: 400_000,
  }),
  'voxtral-small-24b': Object.freeze({
    inputPer1MTokensMicroUsd: 150_000,
    outputPer1MTokensMicroUsd: 400_000,
  }),
  'qwen-embed-text': Object.freeze({
    inputPer1MTokensMicroUsd: 20_000,
    outputPer1MTokensMicroUsd: 0,
  }),
  'nomic-embed-text': Object.freeze({
    inputPer1MTokensMicroUsd: 20_000,
    outputPer1MTokensMicroUsd: 0,
  }),
});

/** Tinfoil TTS pricing: $15.00 per 1,000,000 input characters (15 micro-USD / char). */
export const TINFOIL_TTS_MICRO_USD_PER_1M_CHARS = 15_000_000;

/** Tinfoil STT pricing: $0.003 per minute (3,000 micro-USD / min = 50 micro-USD / sec). */
export const TINFOIL_STT_MICRO_USD_PER_MINUTE = 3_000;

/** Compressed audio bitrate fallback (~128 kbps = 16,000 bytes/sec) when `usage.seconds` is absent. */
export const TINFOIL_STT_FALLBACK_BYTES_PER_SECOND = 16_000;

function nonNegativeFinite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function clampSettleMicroUsd(rawMicroUsd: number): number {
  if (!Number.isFinite(rawMicroUsd) || rawMicroUsd <= 0) return 0;
  const rounded = Math.round(rawMicroUsd);
  const bounded = rounded === 0 ? 1 : rounded;
  return Math.min(MAX_TINFOIL_SETTLE_MICRO_USD, bounded);
}

function resolveModelRate(model?: string): { rate: Readonly<TinfoilModelRate>; catalogued: boolean } {
  const key = typeof model === 'string' ? model.trim().toLowerCase() : '';
  if (key && Object.hasOwn(TINFOIL_MODEL_RATES, key)) {
    return { rate: TINFOIL_MODEL_RATES[key]!, catalogued: true };
  }
  return { rate: TINFOIL_UNCATALOGUED_MODEL_RATE, catalogued: false };
}

/**
 * Computes per-call Tinfoil chat/embeddings/safeguard cost from decrypted `usage`.
 * Catalogued models return `costSource: 'usage_calculated'`; uncatalogued models
 * use the `$0.60 / $1.50` per 1M token fallback and return `costSource: 'estimated'`.
 */
export function computeTinfoilChatCostMicroUsd(model: string, usage?: TinfoilTokenUsage | null): TinfoilCostResult {
  const { rate, catalogued } = resolveModelRate(model);
  const rawPrompt = nonNegativeFinite(usage?.promptTokens ?? usage?.prompt_tokens);
  const rawCompletion = nonNegativeFinite(usage?.completionTokens ?? usage?.completion_tokens);
  const rawTotal = nonNegativeFinite(usage?.totalTokens ?? usage?.total_tokens);
  const effectivePrompt = rawPrompt === 0 && rawCompletion === 0 && rawTotal > 0 ? rawTotal : rawPrompt;
  const cachedPrompt = Math.min(effectivePrompt, nonNegativeFinite(usage?.cachedPromptTokens));
  const uncachedPrompt = Math.max(0, effectivePrompt - cachedPrompt);
  const cachedRate = rate.cachedInputPer1MTokensMicroUsd ?? rate.inputPer1MTokensMicroUsd;
  const rawMicroUsd =
    (uncachedPrompt * rate.inputPer1MTokensMicroUsd +
      cachedPrompt * cachedRate +
      rawCompletion * rate.outputPer1MTokensMicroUsd) /
    1_000_000;
  return {
    actualMicroUsd: clampSettleMicroUsd(rawMicroUsd),
    costSource: catalogued ? 'usage_calculated' : 'estimated',
  };
}

/**
 * Computes Tinfoil `/v1/audio/speech` TTS cost from input character count.
 */
export function computeTinfoilTtsCostMicroUsd(chars: number, _model?: string): TinfoilCostResult {
  const safeChars = Math.floor(nonNegativeFinite(chars));
  const rawMicroUsd = (safeChars * TINFOIL_TTS_MICRO_USD_PER_1M_CHARS) / 1_000_000;
  return {
    actualMicroUsd: clampSettleMicroUsd(rawMicroUsd),
    costSource: 'usage_calculated',
  };
}

/**
 * Computes Tinfoil `/v1/audio/transcriptions` STT cost from `usage.seconds` (`'usage_calculated'`),
 * falling back to audio payload byte length (`'estimated'`) when `usage.seconds` is absent.
 */
export function computeTinfoilSttCostMicroUsd(
  seconds: number | undefined,
  byteLengthFallback?: number,
  _model?: string,
): TinfoilCostResult {
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) {
    const rawMicroUsd = (seconds * TINFOIL_STT_MICRO_USD_PER_MINUTE) / 60;
    return {
      actualMicroUsd: clampSettleMicroUsd(rawMicroUsd),
      costSource: 'usage_calculated',
    };
  }
  const safeBytes = nonNegativeFinite(byteLengthFallback);
  const estimatedSeconds = safeBytes > 0 ? Math.max(1, safeBytes / TINFOIL_STT_FALLBACK_BYTES_PER_SECOND) : 0;
  const rawMicroUsd = (estimatedSeconds * TINFOIL_STT_MICRO_USD_PER_MINUTE) / 60;
  return {
    actualMicroUsd: clampSettleMicroUsd(rawMicroUsd),
    costSource: 'estimated',
  };
}

/**
 * Estimates per-call cost for an aborted/interrupted chat stream or short-timeout call
 * missing final `usage` tokens, using ~4 chars/token approximation (`costSource: 'estimated'`).
 */
export function estimateAbortedChatCostMicroUsd(
  promptChars: number,
  streamedChars: number,
  model?: string,
): TinfoilCostResult {
  const { rate } = resolveModelRate(model);
  const safePromptChars = nonNegativeFinite(promptChars);
  const safeStreamedChars = nonNegativeFinite(streamedChars);
  const estPromptTokens = safePromptChars > 0 ? Math.ceil(safePromptChars / 4) : 0;
  const estCompletionTokens = safeStreamedChars > 0 ? Math.ceil(safeStreamedChars / 4) : 0;
  const rawMicroUsd =
    (estPromptTokens * rate.inputPer1MTokensMicroUsd + estCompletionTokens * rate.outputPer1MTokensMicroUsd) /
    1_000_000;
  return {
    actualMicroUsd: clampSettleMicroUsd(rawMicroUsd),
    costSource: 'estimated',
  };
}
