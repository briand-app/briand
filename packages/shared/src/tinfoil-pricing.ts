export interface TinfoilModelPricing {
  /** USD per 1M uncached input tokens (= micro-USD per input token). */
  readonly inputPer1M: number;
  /** Optional USD per 1M cached input tokens (= micro-USD per cached input token). */
  readonly cachedInputPer1M?: number;
  /** USD per 1M output tokens (= micro-USD per output token). */
  readonly outputPer1M: number;
  /** Optional fixed per-request fee in micro-USD (used by Whisper/Voxtral audio endpoints). */
  readonly perRequestMicroUsd?: number;
}

export interface TinfoilTokenUsageInput {
  promptTokens?: number;
  completionTokens?: number;
  cachedPromptTokens?: number;
}

/** Internal weekly bucket allowances in micro-USD (NEVER rendered as `$` or `credits` to users). */
export const PRIVATE_AI_WEEKLY_ALLOWANCE_MICRO_USD = 12_500_000;
export const IMAGE_GEN_WEEKLY_ALLOWANCE_MICRO_USD = 3_750_000;
export const VIDEO_GEN_WEEKLY_ALLOWANCE_MICRO_USD = 7_500_000;

/** Conservative fallback when an approved model is not listed explicitly. */
export const DEFAULT_TINFOIL_FALLBACK_PRICING: Readonly<TinfoilModelPricing> = Object.freeze({
  inputPer1M: 0.6,
  outputPer1M: 1.45,
});

/**
 * Tinfoil per-model token & per-request pricing catalog (USD per 1M tokens / micro-USD per request).
 * Covers every model in `DEFAULT_TINFOIL_MODELS`.
 */
export const TINFOIL_MODEL_PRICING: Readonly<Record<string, Readonly<TinfoilModelPricing>>> = Object.freeze({
  'deepseek-v4-1-flash-1214': Object.freeze({ inputPer1M: 0.6, cachedInputPer1M: 0.01, outputPer1M: 1.45 }),
  'deepseek-v4-1-flash': Object.freeze({ inputPer1M: 0.6, cachedInputPer1M: 0.01, outputPer1M: 1.45 }),
  'inkling-2-small': Object.freeze({ inputPer1M: 0.3, cachedInputPer1M: 0.03, outputPer1M: 1.0 }),
  'gpt-oss-120b': Object.freeze({ inputPer1M: 0.15, outputPer1M: 0.6 }),
  'gpt-oss-safeguard-120b': Object.freeze({ inputPer1M: 0.15, outputPer1M: 0.6 }),
  'gemma4-31b': Object.freeze({ inputPer1M: 0.4, outputPer1M: 1.0 }),
  'qwen-embed-text': Object.freeze({ inputPer1M: 0.02, outputPer1M: 0 }),
  'nomic-embed-text': Object.freeze({ inputPer1M: 0.016, outputPer1M: 0 }),
  'kimi-k3-1-pro': Object.freeze({ inputPer1M: 4.0, cachedInputPer1M: 0.4, outputPer1M: 20.0 }),
  'glm-5-3': Object.freeze({ inputPer1M: 1.8, cachedInputPer1M: 0.45, outputPer1M: 5.75 }),
  'llama3-3-70b': Object.freeze({ inputPer1M: 1.75, outputPer1M: 2.75 }),
  'whisper-large-v3-turbo': Object.freeze({ inputPer1M: 0, outputPer1M: 0, perRequestMicroUsd: 10_000 }),
  'voxtral-tts': Object.freeze({ inputPer1M: 0, outputPer1M: 0, perRequestMicroUsd: 2_000 }),
  'qwen3-tts': Object.freeze({ inputPer1M: 0, outputPer1M: 0, perRequestMicroUsd: 2_000 }),
  'voxtral-small-24b': Object.freeze({ inputPer1M: 0.2, outputPer1M: 0.6, perRequestMicroUsd: 1_000 }),
});

function nonNegFinite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function getTinfoilModelPricing(model: string): Readonly<TinfoilModelPricing> {
  const normalized = typeof model === 'string' ? model.trim().toLowerCase() : '';
  return TINFOIL_MODEL_PRICING[normalized] ?? DEFAULT_TINFOIL_FALLBACK_PRICING;
}

/**
 * Computes exact non-negative integer micro-USD cost for a Tinfoil call from token usage
 * and any fixed per-request fee.
 * Because `$1.00 = 1_000_000 micro-USD`, `$X / 1M tokens` equals `X micro-USD / token`.
 */
export function computeTinfoilMicroUsd(model: string, usage?: TinfoilTokenUsageInput): number {
  const pricing = getTinfoilModelPricing(model);
  const promptTokens = nonNegFinite(usage?.promptTokens);
  const cachedTokens = Math.min(promptTokens, nonNegFinite(usage?.cachedPromptTokens));
  const uncachedTokens = promptTokens - cachedTokens;
  const completionTokens = nonNegFinite(usage?.completionTokens);
  const cachedRate = pricing.cachedInputPer1M ?? pricing.inputPer1M;
  const rawMicroUsd =
    uncachedTokens * pricing.inputPer1M +
    cachedTokens * cachedRate +
    completionTokens * pricing.outputPer1M +
    (pricing.perRequestMicroUsd ?? 0);
  const rounded = Math.round(rawMicroUsd);
  if (rounded > 0) return rounded;
  return rawMicroUsd > 0 ? 1 : 0;
}

/**
 * Estimates percentage of weekly allowance for an external image (`$3.75/wk`) or video (`$7.50/wk`)
 * generation, rounded to 1 decimal place (minimum `0.1` for positive estimates).
 */
export function estimateMediaUsagePercent(kind: 'image' | 'video', estMicroUsd: number): number {
  if (!Number.isFinite(estMicroUsd) || estMicroUsd <= 0) return 0;
  const allowance = kind === 'image' ? IMAGE_GEN_WEEKLY_ALLOWANCE_MICRO_USD : VIDEO_GEN_WEEKLY_ALLOWANCE_MICRO_USD;
  const pct = Math.round((estMicroUsd / allowance) * 1000) / 10;
  return pct > 0 ? pct : 0.1;
}
