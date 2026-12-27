import { randomBytes } from 'node:crypto';
import type { ModelRouting } from './types.js';

/** Exact reviewed version of the `tinfoil` (`tinfoil-js`) SDK pinned in `@briand/server`. */
export const PINNED_TINFOIL_SDK_VERSION = '2.1.0';

export const PINNED_TINFOIL_ORIGIN = 'https://inference.tinfoil.sh';
export const PINNED_TINFOIL_ROUTER_HOST = 'inference.tinfoil.sh';
export const PINNED_TINFOIL_ROUTER_PROJECT = 'tinfoilsh/confidential-model-router';
export const PINNED_TINFOIL_GATEWAY_ORIGIN = 'https://inference-gateway.tinfoil.sh';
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
export const OUTBOUND_PROXY_ALLOWED_HEADERS = [
  'authorization',
  'content-type',
  'x-tinfoil-enclave-url',
  'ehbp-encapsulated-key',
  'accept',
  'x-briand-session-id',
] as const;
export const OUTBOUND_PROXY_ALLOWED_HEADER_SET: ReadonlySet<string> = new Set(OUTBOUND_PROXY_ALLOWED_HEADERS);

/**
 * Exact response headers needed to decrypt/process EHBP responses.
 * `Ehbp-Response-Nonce` must be forwarded untouched by the blind proxy.
 */
export const INBOUND_PROXY_REQUIRED_HEADERS = ['ehbp-response-nonce'] as const;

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
  embeddings: 'nomic-embed-text',
  vision: 'gemma4-31b',
  coding: 'inkling-2-small',
  speechTranscription: 'whisper-large-v3-turbo',
  speechSynthesis: 'voxtral-tts',
  extraApproved: Object.freeze([
    'gpt-oss-120b',
    'kimi-k3-1-pro',
    'glm-5-3',
    'llama3-3-70b',
    'qwen-embed-text',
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

export type TinfoilTransportMode = 'router-ehbp' | 'direct-enclave-ehbp' | 'gateway-ehbp';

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
  /** True in default Inference Router mode, where the attested router decrypts requests and verifies downstream model enclaves transitively. */
  readonly transitiveRouterTrust: boolean;
  /** False unless direct GPU quote verification on pinned model replicas is proven; never claimed in router mode. */
  readonly directGpuQuoteVerified: boolean;
  readonly promptCachingDisabled: true;
  readonly providerHostedToolsDisabled: true;
  readonly openRouterFallback: false;
  readonly pinnedSdkVersion: string;
  readonly allowedPaths: readonly ApprovedBlindProxyPath[];
  readonly realtimeWebSocket: typeof TINFOIL_REALTIME_WS_GATE;
  readonly disclosure: string;
}

export function buildTrustDisclosure(
  mode: TinfoilTransportMode,
  options?: { directGpuQuoteVerified?: boolean },
): TinfoilTrustDisclosure {
  const transitiveRouterTrust = mode === 'router-ehbp';
  const directGpuQuoteVerified = mode === 'router-ehbp' ? false : Boolean(options?.directGpuQuoteVerified);
  const disclosure = transitiveRouterTrust
    ? 'Default Tinfoil Inference Router mode (EHBP via blind proxy): the attested router enclave can decrypt requests and transitively verifies downstream model enclaves. Direct GPU quote verification is not claimed.'
    : mode === 'gateway-ehbp'
      ? 'Tinfoil Gateway mode (EHBP via blind proxy): request bodies are sealed directly to pinned model replica enclaves; the gateway routes ciphertext and metadata only.'
      : 'Direct Tinfoil enclave mode (EHBP via blind proxy): request bodies are sealed directly to the single pinned enclave verified under caller-supplied trust roots.';
  return Object.freeze({
    mode,
    transitiveRouterTrust,
    directGpuQuoteVerified,
    promptCachingDisabled: true as const,
    providerHostedToolsDisabled: true as const,
    openRouterFallback: false as const,
    pinnedSdkVersion: PINNED_TINFOIL_SDK_VERSION,
    allowedPaths: APPROVED_BLIND_PROXY_PATHS,
    realtimeWebSocket: TINFOIL_REALTIME_WS_GATE,
    disclosure,
  });
}

/** Strict OpenRouter host check so confidential mode can never target OpenRouter endpoints. */
export function isOpenRouterHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
}

export function isLoopbackHost(hostname: string): boolean {
  const bare = (hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname).toLowerCase();
  if (bare === 'localhost' || bare === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare)) return true;
  return /^(?:0*:)+0*1$/.test(bare);
}

/** Refuses IP literals in private, loopback, link-local, metadata, multicast, CGNAT, or unspecified ranges. */
export function isPrivateOrReservedIp(hostname: string): boolean {
  const bare = (hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname).toLowerCase();
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare)) {
    const parts = bare.split('.').map(Number);
    if (parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (bare.includes(':')) {
    if (bare === '::' || bare === '::1') return true;
    if (bare.startsWith('::ffff:')) return true; // IPv4-mapped IPv6 refused unconditionally.
    if (/^(?:fc|fd|fe8|fe9|fea|feb|ff)/i.test(bare)) return true;
    return false;
  }
  return false;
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
  if (isPrivateOrReservedIp(hostname)) return false;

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
  if (!isLoopbackHost(parsed.hostname) && isPrivateOrReservedIp(parsed.hostname)) {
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
    models.coding,
    models.speechTranscription,
    models.speechSynthesis,
    ...(models.extraApproved ?? []),
  ]);
  set.delete('');
  return set;
}

/** Fields specific to OpenRouter or prompt caching that must never enter an EHBP body. */
const STRIPPED_TOP_LEVEL_FIELDS = [
  'prompt_cache_key',
  'prompt_cache',
  'cache_control',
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

const CACHE_CONTROL_RECURSIVE_KEYS = new Set(['cache_control', 'prompt_cache_key', 'prompt_cache']);

function stripCacheControlDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCacheControlDeep);
  if (!value || typeof value !== 'object') return value;
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (CACHE_CONTROL_RECURSIVE_KEYS.has(k)) continue;
    out[k] = stripCacheControlDeep(v);
  }
  return out;
}

export interface SanitizeBodyResult {
  body: Record<string, unknown>;
  rejectedReason?: 'model-not-allowed' | 'hosted-tool-forbidden';
}

/**
 * Enforces model policy, hard-disables prompt caching, and disables provider-hosted tools
 * inside the JSON body BEFORE EHBP encryption.
 *
 * For `/v1/chat/completions`, injects a fresh 256-bit random `user_cache_secret` on every
 * single request (overwriting any caller-supplied/static value) so neither Tinfoil's router
 * nor `tinfoil`'s process-lifetime `withCacheSecret` can share cached prefixes across calls.
 */
export function sanitizeEhbpJsonBody(
  path: ApprovedBlindProxyPath,
  rawBody: Record<string, unknown>,
  options: {
    allowedModels: ReadonlySet<string>;
    injectPerRequestCacheSecret?: boolean;
  },
): SanitizeBodyResult {
  const model = typeof rawBody.model === 'string' ? rawBody.model.trim() : '';
  if (!model || !options.allowedModels.has(model)) {
    return { body: {}, rejectedReason: 'model-not-allowed' };
  }

  // Reject any provider-hosted tool before stripping so callers cannot silently degrade security.
  if (Array.isArray(rawBody.tools)) {
    for (const tool of rawBody.tools) {
      if (!tool || typeof tool !== 'object' || (tool as { type?: unknown }).type !== 'function') {
        return { body: {}, rejectedReason: 'hosted-tool-forbidden' };
      }
      const fn = (tool as { function?: unknown }).function;
      if (!fn || typeof fn !== 'object' || typeof (fn as { name?: unknown }).name !== 'string') {
        return { body: {}, rejectedReason: 'hosted-tool-forbidden' };
      }
    }
  }
  if (rawBody.tool_choice !== undefined) {
    const tc = rawBody.tool_choice;
    if (typeof tc === 'string') {
      if (tc !== 'none' && tc !== 'auto' && tc !== 'required') {
        return { body: {}, rejectedReason: 'hosted-tool-forbidden' };
      }
    } else if (tc && typeof tc === 'object' && !Array.isArray(tc)) {
      if ((tc as { type?: unknown }).type !== 'function') {
        return { body: {}, rejectedReason: 'hosted-tool-forbidden' };
      }
    } else {
      return { body: {}, rejectedReason: 'hosted-tool-forbidden' };
    }
  }

  const cleaned = stripCacheControlDeep(rawBody) as Record<string, unknown>;
  for (const field of STRIPPED_TOP_LEVEL_FIELDS) {
    delete cleaned[field];
  }
  cleaned.model = model;

  if (path === '/v1/chat/completions') {
    if (options.injectPerRequestCacheSecret !== false) {
      // Unique ephemeral value per call defeats shared prefix caching AND prevents
      // `tinfoil`'s `withCacheSecret` from injecting a static process-wide secret.
      cleaned.user_cache_secret = randomBytes(32).toString('hex');
    } else {
      delete cleaned.user_cache_secret;
    }
  } else {
    delete cleaned.user_cache_secret;
  }

  return { body: cleaned };
}

export function isSafeguardModel(model: string): boolean {
  return /^(?:openai\/)?gpt-oss-safeguard\b/i.test(model);
}
