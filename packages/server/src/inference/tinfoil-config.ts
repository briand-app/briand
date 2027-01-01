import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { isLoopbackHost, isPrivateOrReservedIp } from '@briand/shared/oauth-mcp';
import type { ModelRouting } from './types.js';

export { isLoopbackHost, isPrivateOrReservedIp };

/** Exact reviewed version of the `tinfoil` (`tinfoil-js`) SDK pinned in `@briand/server`. */
export const PINNED_TINFOIL_SDK_VERSION = '2.1.0';

export const PINNED_TINFOIL_ORIGIN = 'https://inference.tinfoil.sh';
export const PINNED_TINFOIL_ROUTER_HOST = 'inference.tinfoil.sh';
export const PINNED_TINFOIL_ROUTER_PROJECT = 'tinfoilsh/confidential-model-router';
export const DEFAULT_MAX_FRESHNESS_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Exact API paths allowed across the Cloudflare blind Tinfoil EHBP Auth Proxy.
 * `/v1/realtime` is intentionally EXCLUDED (see `TINFOIL_REALTIME_WS_GATE`).
 */
export const APPROVED_BLIND_PROXY_PATHS = [
  '/v1/chat/completions',
  '/v1/embeddings',
  '/v1/audio/transcriptions',
  '/v1/audio/speech',
] as const;
export type ApprovedBlindProxyPath = (typeof APPROVED_BLIND_PROXY_PATHS)[number];
const APPROVED_PATH_SET: ReadonlySet<string> = new Set(APPROVED_BLIND_PROXY_PATHS);

/**
 * Outbound headers permitted from the measured TDX worker to the Cloudflare blind proxy.
 * All application/operator metadata headers (`X-Title`, `x-enbox-*`, `X-Generation-Id`, cookies, etc.)
 * are stripped before leaving the guest.
 */
export const TASK_ID_HEADER = 'x-briand-task-id';
export const TASK_CATEGORY_HEADER = 'x-briand-task-category';
export const TASK_DONE_HEADER = 'x-briand-task-done';
export const METER_ID_HEADER = 'x-briand-meter-id';

export const OUTBOUND_PROXY_ALLOWED_HEADERS = [
  'authorization',
  'content-type',
  'x-tinfoil-enclave-url',
  'ehbp-encapsulated-key',
  'accept',
  'x-briand-session-id',
  TASK_ID_HEADER,
  TASK_CATEGORY_HEADER,
  TASK_DONE_HEADER,
] as const;
export const OUTBOUND_PROXY_ALLOWED_HEADER_SET: ReadonlySet<string> = new Set(OUTBOUND_PROXY_ALLOWED_HEADERS);

/**
 * Exact response headers needed to decrypt/process EHBP responses.
 * `Ehbp-Response-Nonce` must be forwarded untouched by the blind proxy.
 */
export const INBOUND_PROXY_REQUIRED_HEADERS = ['ehbp-response-nonce'] as const;
export const INBOUND_PROXY_ALLOWED_HEADERS = ['ehbp-response-nonce', METER_ID_HEADER] as const;

export const ENCLAVE_URL_HEADER = 'x-tinfoil-enclave-url';
export const EHBP_ENCAPSULATED_KEY_HEADER = 'ehbp-encapsulated-key';
export const EHBP_RESPONSE_NONCE_HEADER = 'ehbp-response-nonce';

/**
 * Role-to-model defaults qualified for Tinfoil confidential inference.
 * Operators pin overrides via `approvedModels`; arbitrary request-supplied model names are rejected.
 */
export interface TinfoilModelAllowlist extends ModelRouting {
  safety: string;
  embeddings: string;
  vision: string;
  video?: string;
  coding: string;
  speechTranscription: string;
  speechSynthesis: string;
  /** Additional explicitly approved model IDs per role. */
  extraApproved?: readonly string[];
}

export const DEFAULT_TINFOIL_MODELS: Readonly<TinfoilModelAllowlist> = Object.freeze({
  chat: 'deepseek-v4-1-flash-1214',
  catalog: 'deepseek-v4-1-flash-1214',
  appPlanning: 'deepseek-v4-1-flash-1214',
  appCode: 'inkling-2-small',
  webSearch: 'deepseek-v4-1-flash',
  safety: 'gpt-oss-safeguard-120b',
  embeddings: 'qwen-embed-text',
  vision: 'deepseek-v4-1-flash',
  video: 'gemma4-31b',
  coding: 'inkling-2-small',
  speechTranscription: 'whisper-large-v3-turbo',
  speechSynthesis: 'voxtral-tts',
  extraApproved: Object.freeze([
    'gpt-oss-120b',
    'kimi-k3-1-pro',
    'glm-5-3',
    'llama3-3-70b',
    'nomic-embed-text',
    'qwen3-tts',
    'voxtral-small-24b',
  ]),
});

export const DEFAULT_ALLOWED_ENCLAVE_HOSTS: readonly string[] = Object.freeze([PINNED_TINFOIL_ROUTER_HOST]);

/**
 * Matches Tinfoil router replicas returned by `https://atc.tinfoil.sh/router-attestation`
 * (e.g. `router-0.tinfoil.sh`, `router-12.tinfoil.sh`) while rejecting leading-zero
 * aliases (`router-00.tinfoil.sh`), arbitrary subdomains, ports, and suffixes.
 */
export const TINFOIL_ROUTER_REPLICA_HOST_PATTERN = /^router-(0|[1-9][0-9]{0,3})\.tinfoil\.sh$/;

/** Returns true when a lowercased host is the pinned router or a canonical `router-N.tinfoil.sh` replica. */
export function isAllowedDefaultTinfoilRouterHost(host: string): boolean {
  return host === PINNED_TINFOIL_ROUTER_HOST || TINFOIL_ROUTER_REPLICA_HOST_PATTERN.test(host);
}

/**
 * Returns the strictly reconstructed canonical HTTPS origin for an allowed default
 * Tinfoil router host (never echoing raw caller input), or `null` if disallowed.
 */
export function canonicalTinfoilRouterOrigin(host: string): string | null {
  if (host === PINNED_TINFOIL_ROUTER_HOST) {
    return PINNED_TINFOIL_ORIGIN;
  }
  const match = TINFOIL_ROUTER_REPLICA_HOST_PATTERN.exec(host);
  if (!match) {
    return null;
  }
  return `https://router-${match[1]}.tinfoil.sh`;
}

export type TinfoilTransportMode = 'router-ehbp';

/**
 * Explicit gating record for live WebSocket streaming transcription (`/v1/realtime`).
 * EHBP protects HTTP request/response bodies only; WebSockets cannot be carried through
 * the Cloudflare blind proxy without either breaking end-to-end encryption or exposing
 * `TINFOIL_API_KEY` to a client-side pinned socket.
 */
export const TINFOIL_REALTIME_WS_GATE = Object.freeze({
  path: '/v1/realtime',
  supportedOverBlindProxy: false as const,
  status: 'gated' as const,
  fallbackPath: '/v1/audio/transcriptions' as const,
  reason:
    'Live /v1/realtime WebSockets are gated in confidential blind-proxy mode because EHBP seals HTTP bodies only and cannot carry protocol upgrades. Ship turn-based /v1/audio/transcriptions and /v1/audio/speech over EHBP until Tinfoil confirms a blind-proxy path (short-lived scoped subkeys or EHBP-over-WS).',
});

export interface TinfoilTrustDisclosure {
  readonly mode: TinfoilTransportMode;
  /** True in Inference Router mode, where the attested router decrypts requests and verifies downstream model enclaves transitively. */
  readonly transitiveRouterTrust: true;
  /** Direct GPU quote verification is not claimed in Inference Router mode. */
  readonly directGpuQuoteVerified: false;
  readonly promptCaching: 'session-isolated';
  readonly providerHostedToolsDisabled: true;
  readonly openRouterFallback: false;
  readonly pinnedSdkVersion: string;
  readonly allowedPaths: readonly ApprovedBlindProxyPath[];
  readonly realtimeWebSocket: typeof TINFOIL_REALTIME_WS_GATE;
  readonly disclosure: string;
}

export function buildTrustDisclosure(mode: TinfoilTransportMode = 'router-ehbp'): TinfoilTrustDisclosure {
  return Object.freeze({
    mode,
    transitiveRouterTrust: true as const,
    directGpuQuoteVerified: false as const,
    promptCaching: 'session-isolated' as const,
    providerHostedToolsDisabled: true as const,
    openRouterFallback: false as const,
    pinnedSdkVersion: PINNED_TINFOIL_SDK_VERSION,
    allowedPaths: APPROVED_BLIND_PROXY_PATHS,
    realtimeWebSocket: TINFOIL_REALTIME_WS_GATE,
    disclosure:
      'Default Tinfoil Inference Router mode (EHBP via blind proxy): the attested router enclave can decrypt requests and transitively verifies downstream model enclaves. Direct GPU quote verification is not claimed.',
  });
}

/** Strict OpenRouter host check so confidential mode can never target OpenRouter endpoints. */
export function isOpenRouterHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
}

function isIpLiteralHost(hostname: string): boolean {
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return bare.includes(':') || isIP(bare) !== 0;
}

/** Canonical lowercase hostname validation (rejects trailing dots, IP obfuscation, userinfo, whitespace). */
export function isCanonicalEnclaveHost(host: string, allowLoopbackForTests = false): boolean {
  if (!host || host.length > 253) return false;
  if (/[\s/\\?#@]/.test(host)) return false;
  if (isOpenRouterHost(host)) return false;

  let hostname = host;
  const colonIdx = host.lastIndexOf(':');
  if (host.startsWith('[')) {
    const closeIdx = host.indexOf(']');
    if (closeIdx < 0) return false;
    hostname = host.slice(0, closeIdx + 1);
    const rest = host.slice(closeIdx + 1);
    if (rest !== '') {
      if (!allowLoopbackForTests) return false;
      if (!/^:[1-9][0-9]{0,4}$/.test(rest) || Number(rest.slice(1)) > 65535) return false;
    }
  } else if (colonIdx >= 0) {
    if (!allowLoopbackForTests) return false;
    const port = host.slice(colonIdx + 1);
    if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535 || port === '443') return false;
    hostname = host.slice(0, colonIdx);
  }

  if (hostname.endsWith('.')) return false;
  if (isLoopbackHost(hostname)) return allowLoopbackForTests;
  if (isIpLiteralHost(hostname) && isPrivateOrReservedIp(hostname)) return false;

  const labels = hostname.split('.');
  if (labels.length < 2) return false;
  if (!labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return false;
  const last = labels[labels.length - 1]!;
  // Reject ambiguous numeric TLD spellings (e.g., 127.1, 0x7f.0.0.1).
  if (/^[0-9]+$/.test(last) || /^0x/i.test(last)) return false;
  return true;
}

export function normalizeProxyUrl(
  proxyURL: string,
  allowLoopbackForTests = false,
): {
  href: string;
  origin: string;
  basePath: string;
} {
  if (typeof proxyURL !== 'string' || !proxyURL.trim()) {
    throw new Error('Proxy URL must be a non-empty string.');
  }
  const parsed = new URL(proxyURL);
  if (parsed.username || parsed.password) throw new Error('Proxy URL must not contain credentials.');
  if (proxyURL.includes('?') || proxyURL.includes('#')) {
    throw new Error('Proxy URL must not contain a query string or fragment.');
  }
  if (isOpenRouterHost(parsed.hostname)) {
    throw new Error('OpenRouter hosts are forbidden in confidential mode.');
  }
  const isHttps = parsed.protocol === 'https:';
  const isAllowedLoopbackHttp = parsed.protocol === 'http:' && allowLoopbackForTests && isLoopbackHost(parsed.hostname);
  if (!isHttps && !isAllowedLoopbackHttp) {
    throw new Error('Proxy URL must use HTTPS.');
  }
  if (
    !(allowLoopbackForTests && isLoopbackHost(parsed.hostname)) &&
    (isLoopbackHost(parsed.hostname) || (isIpLiteralHost(parsed.hostname) && isPrivateOrReservedIp(parsed.hostname)))
  ) {
    throw new Error('Proxy URL must not target private or reserved IP ranges.');
  }
  if (!parsed.pathname.endsWith('/')) parsed.pathname += '/';
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return {
    href: parsed.href,
    origin: parsed.origin,
    basePath,
  };
}

/** Extracts and validates the relative API path under `basePath`, rejecting traversal, queries, and unapproved paths. */
export function resolveApprovedProxyPath(requestUrl: URL, basePath: string): ApprovedBlindProxyPath | null {
  if (requestUrl.search || requestUrl.hash) return null;
  const rawPathname = requestUrl.pathname;
  if (rawPathname.includes('\\') || rawPathname.includes('..') || /%2e|%2f|%5c|%00/i.test(rawPathname)) {
    return null;
  }
  if (rawPathname.includes('//')) return null;
  let relative = rawPathname;
  if (basePath) {
    if (!rawPathname.startsWith(`${basePath}/`)) return null;
    relative = rawPathname.slice(basePath.length);
  }
  if (APPROVED_PATH_SET.has(relative)) return relative as ApprovedBlindProxyPath;
  return null;
}

/** Build the complete approved model set from a `TinfoilModelAllowlist`. */
export function approvedModelSet(models: Readonly<TinfoilModelAllowlist>): Set<string> {
  const set = new Set<string>([
    models.chat,
    models.catalog,
    models.appPlanning,
    models.appCode,
    models.webSearch,
    models.safety,
    models.embeddings,
    models.vision,
    ...(models.video ? [models.video] : []),
    models.coding,
    models.speechTranscription,
    models.speechSynthesis,
    ...(models.extraApproved ?? []),
  ]);
  set.delete('');
  return set;
}

/** Top-level fields specific to OpenRouter or provider metadata that must never enter an EHBP body. */
const STRIPPED_TOP_LEVEL_FIELDS = [
  'plugins',
  'web_search_options',
  'provider',
  'route',
  'transforms',
  'models',
  'user',
  'metadata',
  'store',
] as const;
const STRIPPED_TOP_LEVEL_FIELD_SET: ReadonlySet<string> = new Set(STRIPPED_TOP_LEVEL_FIELDS);

const VALID_CACHE_SECRET_PATTERN = /^[0-9a-f]{64}$/i;

/** Cache-control and cache-isolation fields stripped recursively at every depth (case-insensitive). */
const CACHE_CONTROL_RECURSIVE_KEYS = new Set([
  'cache_control',
  'prompt_cache_key',
  'prompt_cache',
  'user_cache_secret',
  'cache_salt',
]);
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasMixedCaseAlias(obj: Record<string, unknown>, exactLowerNames: ReadonlySet<string>): boolean {
  for (const k of Object.keys(obj)) {
    const lower = k.toLowerCase();
    if (exactLowerNames.has(lower) && k !== lower) return true;
  }
  return false;
}

function stripCacheControlDeep(value: unknown, seen = new WeakSet<object>(), isTopLevel = false): unknown {
  if (typeof value === 'function') return undefined;
  if (!value || typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) {
    throw new Error('Circular reference in EHBP request body.');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => stripCacheControlDeep(item, seen, false));
    }
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src)) {
      if (typeof v === 'function' || FORBIDDEN_PROTO_KEYS.has(k)) continue;
      const lower = k.toLowerCase();
      if (CACHE_CONTROL_RECURSIVE_KEYS.has(lower)) continue;
      if (isTopLevel && STRIPPED_TOP_LEVEL_FIELD_SET.has(lower)) continue;
      out[k] = stripCacheControlDeep(v, seen, false);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export interface SanitizeBodyResult {
  body: Record<string, unknown>;
  rejectedReason?: 'model-not-allowed' | 'hosted-tool-forbidden';
}

const TOOL_OBJECT_KEYS = new Set(['type', 'function']);
const TOOL_FN_KEYS = new Set(['name']);

function isValidFunctionTool(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (hasMixedCaseAlias(obj, TOOL_OBJECT_KEYS) || obj.type !== 'function') return false;
  const fn = obj.function;
  if (!fn || typeof fn !== 'object' || Array.isArray(fn)) return false;
  return (
    !hasMixedCaseAlias(fn as Record<string, unknown>, TOOL_FN_KEYS) &&
    typeof (fn as { name?: unknown }).name === 'string' &&
    Boolean((fn as { name: string }).name.trim())
  );
}

/**
 * Enforces model policy, scopes prompt caching to an isolated 256-bit secret, and disables
 * provider-hosted tools inside the JSON body BEFORE EHBP encryption.
 *
 * Clones into a clean plain snapshot first (single-pass read, eliminating getter TOCTOU),
 * strips caller-supplied `user_cache_secret`, `cache_salt`, and cache-control fields
 * case-insensitively at every depth, then validates `model`, `tools`, and `tool_choice`.
 * For `/v1/chat/completions`, injects `options.userCacheSecret` (a RAM-only per-transport
 * 256-bit hex secret) or fails closed to a fresh ephemeral 256-bit secret when omitted/invalid.
 */
export function sanitizeEhbpJsonBody(
  path: ApprovedBlindProxyPath,
  rawBody: Record<string, unknown>,
  options: {
    allowedModels: ReadonlySet<string>;
    userCacheSecret?: string;
  },
): SanitizeBodyResult {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { body: {}, rejectedReason: 'model-not-allowed' };
  }
  const cleaned = stripCacheControlDeep(rawBody, new WeakSet(), true) as Record<string, unknown>;

  // Reject mixed-case aliases of security-critical fields so case-insensitive JSON decoders
  // (such as Go `encoding/json`) can never bind an unvalidated `Model`, `Tools`, or `Tool_Choice`.
  for (const k of Object.keys(cleaned)) {
    const lower = k.toLowerCase();
    if (lower === 'model' && k !== 'model') {
      return { body: {}, rejectedReason: 'model-not-allowed' };
    }
    if ((lower === 'tools' && k !== 'tools') || (lower === 'tool_choice' && k !== 'tool_choice')) {
      return { body: {}, rejectedReason: 'hosted-tool-forbidden' };
    }
  }

  const model = typeof cleaned.model === 'string' ? cleaned.model.trim() : '';
  if (!model || !options.allowedModels.has(model)) {
    return { body: {}, rejectedReason: 'model-not-allowed' };
  }

  // Reject any non-array `tools` or provider-hosted tool so callers cannot silently degrade security.
  if (cleaned.tools !== undefined) {
    if (!Array.isArray(cleaned.tools) || cleaned.tools.some(tool => !isValidFunctionTool(tool))) {
      return { body: {}, rejectedReason: 'hosted-tool-forbidden' };
    }
  }
  if (cleaned.tool_choice !== undefined) {
    const tc = cleaned.tool_choice;
    const validString = typeof tc === 'string' && (tc === 'none' || tc === 'auto' || tc === 'required');
    if (!validString && !isValidFunctionTool(tc)) {
      return { body: {}, rejectedReason: 'hosted-tool-forbidden' };
    }
  }

  cleaned.model = model;

  if (path === '/v1/chat/completions') {
    cleaned.user_cache_secret =
      typeof options.userCacheSecret === 'string' && VALID_CACHE_SECRET_PATTERN.test(options.userCacheSecret)
        ? options.userCacheSecret
        : randomBytes(32).toString('hex');
  }

  return { body: cleaned };
}

export function isSafeguardModel(model: string): boolean {
  return /^(?:openai\/)?gpt-oss-safeguard\b/i.test(model);
}

export type TinfoilReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Exact `supported_efforts` values per Tinfoil model (from `https://api.tinfoil.sh/v1/models`). */
const TINFOIL_SUPPORTED_REASONING_EFFORTS: Readonly<Record<string, readonly TinfoilReasoningEffort[]>> = Object.freeze({
  'deepseek-v4-1-flash-1214': Object.freeze(['none', 'low', 'high', 'xhigh', 'max'] as const),
  'deepseek-v4-1-flash': Object.freeze(['none', 'low', 'high', 'xhigh', 'max'] as const),
  'inkling-2-small': Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const),
  'gemma4-31b': Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const),
  'kimi-k3-1-pro': Object.freeze(['low', 'high', 'max'] as const),
  'glm-5-3': Object.freeze(['low', 'high', 'max'] as const),
  'gpt-oss-120b': Object.freeze(['low', 'medium', 'high'] as const),
  'gpt-oss-safeguard-120b': Object.freeze(['low', 'medium', 'high'] as const),
});

/**
 * Resolves a requested reasoning effort (`none` | `low` | `medium` | `high`) to an effort
 * value accepted by `model` on Tinfoil, or `undefined` for non-reasoning / unknown models.
 *
 * - Returns `requested` directly when listed in the model's supported efforts.
 * - Falls back `'none'` -> `'low'` on always-on reasoning models (`kimi-k3-1-pro`, `glm-5-3`, `gpt-oss-*`).
 * - Falls back `'medium'` -> `'high'` on models omitting `'medium'` (`deepseek-v4-1-flash*`, `kimi-k3-1-pro`, `glm-5-3`),
 *   matching Tinfoil's published `effort_map` and preserving strong reasoning on untrusted safety stages & app planning.
 */
export function resolveReasoningEffort(
  model: string,
  requested: 'none' | 'low' | 'medium' | 'high',
): TinfoilReasoningEffort | undefined {
  const supported = TINFOIL_SUPPORTED_REASONING_EFFORTS[model.trim().toLowerCase()];
  if (!supported?.length) return undefined;
  if (supported.includes(requested)) return requested;
  if (requested === 'none') return supported.includes('low') ? 'low' : supported[0];
  if (requested === 'medium') {
    return supported.includes('high') ? 'high' : supported.includes('low') ? 'low' : supported[0];
  }
  if (requested === 'low') return supported[0];
  return supported[supported.length - 1];
}

/**
 * Resolves the `reasoning_effort` value to send when a caller requests `disableReasoning`.
 * Returns `"none"` for models that support disabling thinking, `"low"` for always-on reasoning
 * models whose minimum effort is `"low"`, and `undefined` for non-reasoning or unknown models.
 */
export function resolveDisabledReasoningEffort(model: string): 'none' | 'low' | undefined {
  const resolved = resolveReasoningEffort(model, 'none');
  return resolved === 'none' || resolved === 'low' ? resolved : undefined;
}

/** Returns true when `model` is a known Tinfoil reasoning model accepting `reasoning_effort`. */
export function supportsReasoningEffort(model: string): boolean {
  return resolveReasoningEffort(model, 'low') !== undefined;
}
