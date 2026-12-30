/** Browser-safe OAuth 2.1 / MCP constants, validators, metadata builders, and IP/host checks (zero `node:*` imports). */

export type OAuthErrorFactory = (message: string, code: string, status: number) => Error;

export class OAuthValidationError extends Error {
  constructor(
    message: string,
    readonly code: string = 'invalid_request',
    readonly status: number = 400,
  ) {
    super(message);
    this.name = 'OAuthValidationError';
  }
}

const defaultOAuthError: OAuthErrorFactory = (message, code, status) => new OAuthValidationError(message, code, status);

/** Scopes advertised in OAuth metadata (`scopes_supported`). Omits `offline_access` (still accepted when requested). */
export const OAUTH_ADVERTISED_SCOPES = [
  'memory:read',
  'memory:propose',
  'conversation:sync',
  'session:read',
  'module:read',
  'module:prepare',
  'apps:manage',
] as const;

export const OAUTH_SUPPORTED_SCOPES = [...OAUTH_ADVERTISED_SCOPES, 'offline_access'] as const;

export const ALLOWED_NATIVE_REDIRECT_SCHEMES = new Set([
  'cursor:',
  'vscode:',
  'vscode-insiders:',
  'claude:',
  'windsurf:',
  'zed:',
]);

/** RFC 7636 §4.1: 43-128 unreserved characters `[A-Za-z0-9\-._~]`. */
export const PKCE_CODE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
/** RFC 7636 §4.2 S256: base64url(SHA-256) without padding is always 43 characters. */
export const PKCE_S256_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

export const SUPPORTED_MCP_VERSIONS: readonly string[] = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
export const MCP_APPS_EXTENSION = 'io.modelcontextprotocol/ui';

export const ALLOWED_MCP_RPC_METHODS: ReadonlySet<string> = new Set([
  'initialize',
  'ping',
  'tools/list',
  'tools/call',
  'prompts/list',
  'prompts/get',
  'resources/list',
  'resources/templates/list',
  'resources/read',
]);

export const OAUTH_MAX_URI_LENGTH = 2_048;
export const MCP_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const SUPPORTED_SCOPE_SET = new Set<string>(OAUTH_SUPPORTED_SCOPES);
const IPV4_PART_RE = /^(?:0|[1-9]\d{0,2})$/;

export function isValidMcpHostname(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized.length > 0 && normalized.length <= 253 && MCP_HOSTNAME_RE.test(normalized);
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!IPV4_PART_RE.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out.push(n);
  }
  return out as [number, number, number, number];
}

function parseIpv6Groups(rawIp: string): number[] | null {
  if (rawIp.includes('%')) return null; // Zone-indexed link-local
  let working = rawIp.toLowerCase();
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(working.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    const prefix = working.slice(0, lastColon);
    working = prefix.endsWith(':') ? `${prefix}${hi}:${lo}` : `${prefix}:${hi}:${lo}`;
  }
  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) return null;
  const parseSide = (s: string): number[] | null => {
    if (!s) return [];
    const tokens = s.split(':');
    const nums: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      nums.push(parseInt(tok, 16));
    }
    return nums;
  };
  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0]!);
    const right = parseSide(doubleColonParts[1]!);
    if (!left || !right || left.length + right.length >= 8) return null;
    return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
  }
  const full = parseSide(working);
  return full && full.length === 8 ? full : null;
}

export function isLoopbackHost(host: string): boolean {
  const bare = (host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host).toLowerCase();
  return bare === '127.0.0.1' || bare === '::1' || bare === 'localhost';
}

export function isLoopbackIpv4(host: string): boolean {
  const octets = parseIpv4Octets(host);
  return octets !== null && octets[0] === 127;
}

export function isLoopbackHttpUrl(parsed: URL): boolean {
  return parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname);
}

export function isPrivateIpv4(host: string): boolean {
  const octets = parseIpv4Octets(host);
  if (!octets) return false;
  const [a, b] = octets;
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

export function isRoutableIpv4(host: string): boolean {
  const octets = parseIpv4Octets(host);
  if (!octets) return false;
  const [a, b] = octets;
  return a !== 0 && a !== 127 && !(a === 169 && b === 254) && a < 224;
}

/**
 * Fail-closed SSRF IP blocklist covering all private, loopback, link-local, CGNAT,
 * cloud metadata, multicast, reserved, and IPv4-mapped/NAT64/6to4/ULA IPv6 ranges.
 * Non-IP strings return `true` (blocked).
 */
export function isPrivateOrReservedIp(ip: string, allowLoopbackForTests = false): boolean {
  if (typeof ip !== 'string') return true;
  const raw = ip.trim();
  if (!raw || raw.includes('%')) return true;
  const unbracketed = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;

  const v4 = parseIpv4Octets(unbracketed);
  if (v4) {
    const [a, b, c, d] = v4;
    if (allowLoopbackForTests && a === 127 && b === 0 && c === 0 && d === 1) return false;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && (b & 0xc0) === 64) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24 & 192.0.2.0/24
    if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
    if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
    if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
    if (a >= 224) return true; // 224.0.0.0/4 multicast & reserved
    return false;
  }

  if (unbracketed.includes(':')) {
    const g = parseIpv6Groups(unbracketed);
    if (!g) return true;
    const allZeroPrefix5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    if (allZeroPrefix5 && g[5] === 0) return true; // ::, ::1, ::/96
    if (allZeroPrefix5 && g[5] === 0xffff) return true; // ::ffff:0:0/96 IPv4-mapped
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return true; // IPv4-translated
    if (g[0] === 0x0064 && g[1] === 0xff9b) return true; // NAT64 64:ff9b::/96 & 64:ff9b:1::/48
    if (g[0] === 0x2002) return true; // 6to4 2002::/16
    if (g[0] === 0x2001 && (g[1] === 0x0000 || g[1] === 0x0db8 || (g[1] === 0x0002 && g[2] === 0x0000))) return true;
    if ((g[0]! & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((g[0]! & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
    if ((g[0]! & 0xff00) === 0xff00) return true; // Multicast ff00::/8
    return false;
  }

  return true;
}

export function normalizeResource(resource: string): string {
  return resource.trim().replace(/\/+$/, '');
}

export function validateOAuthRedirectUri(
  rawUrl: string,
  options?: { cimdOrigin?: string; maxLength?: number; createError?: OAuthErrorFactory },
): string {
  const err = options?.createError ?? defaultOAuthError;
  const maxLength = options?.maxLength ?? OAUTH_MAX_URI_LENGTH;
  const cimdOrigin = options?.cimdOrigin;
  if (rawUrl.length > maxLength) {
    throw err(`redirect_uri exceeds ${maxLength} chars.`, 'invalid_redirect_uri', 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw err(
      cimdOrigin ? 'Invalid redirect_uri in CIMD document.' : 'Invalid redirect_uri URL.',
      'invalid_redirect_uri',
      400,
    );
  }
  if (parsed.hash || parsed.username || parsed.password) {
    throw err(
      `${cimdOrigin ? 'CIMD ' : ''}redirect_uri must not contain a fragment or embedded credentials.`,
      'invalid_redirect_uri',
      400,
    );
  }
  if (cimdOrigin) {
    if (parsed.origin !== cimdOrigin) {
      throw err('CIMD redirect_uris must share origin with metadata_url.', 'invalid_redirect_uri', 400);
    }
  } else if (
    parsed.protocol !== 'https:' &&
    !isLoopbackHttpUrl(parsed) &&
    !ALLOWED_NATIVE_REDIRECT_SCHEMES.has(parsed.protocol)
  ) {
    throw err(
      'redirect_uri must use https://, http loopback, or a supported editor URI scheme.',
      'invalid_redirect_uri',
      400,
    );
  }
  return parsed.href;
}

export function matchesRegisteredRedirectUri(
  registeredUris: readonly string[],
  candidate: string,
  options?: { maxLength?: number },
): boolean {
  const maxLength = options?.maxLength ?? OAUTH_MAX_URI_LENGTH;
  if (candidate.length > maxLength) return false;
  let candUrl: URL;
  try {
    candUrl = new URL(candidate);
  } catch {
    return false;
  }
  if (candUrl.hash || candUrl.username || candUrl.password) return false;
  if (registeredUris.includes(candidate)) return true;
  if (!isLoopbackHttpUrl(candUrl)) return false;
  return registeredUris.some(reg => {
    try {
      const regUrl = new URL(reg);
      return (
        isLoopbackHttpUrl(regUrl) &&
        !regUrl.hash &&
        !regUrl.username &&
        !regUrl.password &&
        regUrl.hostname === candUrl.hostname &&
        regUrl.pathname === candUrl.pathname &&
        regUrl.search === candUrl.search
      );
    } catch {
      return false;
    }
  });
}

function dedupeAndValidateOAuthScopes(scopes: readonly string[], createError: OAuthErrorFactory): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of scopes) {
    const scope = String(raw || '').trim();
    if (!scope) continue;
    if (!SUPPORTED_SCOPE_SET.has(scope)) {
      throw createError(`Unsupported OAuth scope: ${scope}.`, 'invalid_scope', 400);
    }
    if (!seen.has(scope)) {
      seen.add(scope);
      unique.push(scope);
    }
  }
  return unique;
}

export function normalizeAndValidateOAuthScopes(
  scopes?: readonly string[],
  options?: { fallback?: readonly string[]; createError?: OAuthErrorFactory },
): string[] {
  const fallback = options?.fallback ?? OAUTH_ADVERTISED_SCOPES;
  const createError = options?.createError ?? defaultOAuthError;
  if (!scopes || scopes.length === 0) return [...fallback];
  const unique = dedupeAndValidateOAuthScopes(scopes, createError);
  if (unique.length === 0) return [...fallback];
  if (unique.length === 1 && unique[0] === 'offline_access') return [...fallback, 'offline_access'];
  return unique;
}

export function resolveOwnerApprovedOAuthScopes(input: {
  requestedScopes: readonly string[];
  ownerSelectedScopes?: readonly string[];
  interactiveConsent?: boolean;
  createError?: OAuthErrorFactory;
}): string[] {
  const createError = input.createError ?? defaultOAuthError;
  const normalizedRequested = normalizeAndValidateOAuthScopes(input.requestedScopes, { createError });
  if (input.ownerSelectedScopes === undefined) return normalizedRequested;
  const selected = dedupeAndValidateOAuthScopes(input.ownerSelectedScopes, createError);
  const set = new Set(selected);
  const dataScopes = [...set].filter(scope => scope !== 'offline_access');
  if (dataScopes.length === 0) {
    throw createError('Select at least one Briand permission before connecting.', 'invalid_scope', 400);
  }
  if (!input.interactiveConsent) {
    const allowedSet = new Set(normalizedRequested);
    const escalated = selected.filter(scope => !allowedSet.has(scope));
    if (escalated.length > 0) {
      throw createError(
        `Cannot grant unrequested OAuth scope(s) outside an interactive consent session: ${escalated.join(', ')}.`,
        'invalid_scope',
        403,
      );
    }
  }
  return set.has('offline_access') ? [...dataScopes, 'offline_access'] : dataScopes;
}

export function buildProtectedResourceMetadata(
  issuerUrl: string,
  options?: { resourceUrl?: string; scopesSupported?: readonly string[] },
) {
  const clean = issuerUrl.replace(/\/+$/, '');
  return {
    resource: options?.resourceUrl ?? `${clean}/mcp`,
    authorization_servers: [clean],
    bearer_methods_supported: ['header'],
    scopes_supported: [...(options?.scopesSupported ?? OAUTH_ADVERTISED_SCOPES)],
  };
}

export function buildOpenIdConfiguration(issuerUrl: string, options?: { scopesSupported?: readonly string[] }) {
  const clean = issuerUrl.replace(/\/+$/, '');
  return {
    issuer: clean,
    authorization_endpoint: `${clean}/oauth/authorize`,
    token_endpoint: `${clean}/oauth/token`,
    jwks_uri: `${clean}/oauth/jwks`,
    registration_endpoint: `${clean}/oauth/register`,
    revocation_endpoint: `${clean}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...(options?.scopesSupported ?? OAUTH_ADVERTISED_SCOPES)],
    client_id_metadata_document_supported: true,
    // Every authorization response carries `iss` (RFC 9207), so clients can tell issuers apart.
    authorization_response_iss_parameter_supported: true,
  };
}

export function buildMcpServerInfo(
  baseUrl: string,
  options?: { name?: string; title?: string; version?: string; includeIcons?: boolean },
) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return {
    name: options?.name ?? 'briand',
    title: options?.title ?? 'Briand',
    version: options?.version ?? '2.0.0',
    ...(options?.includeIcons === false
      ? {}
      : { icons: [{ src: `${cleanBase}/favicon.svg`, mimeType: 'image/svg+xml' }] }),
  };
}

export function buildMcpServerCard(
  baseUrl: string,
  options?: {
    title?: string;
    description?: string;
    websiteUrl?: string;
    resourceUrl?: string;
    includeIcons?: boolean;
  },
) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
    name: 'app.briand/mcp',
    version: '2.0.0',
    title: options?.title ?? 'Briand',
    description:
      options?.description ??
      'Personal AI memory, encrypted Enbox collections, and wallet-connected personal apps with owner approval on every write.',
    websiteUrl: options?.websiteUrl ?? 'https://briand.app',
    repository: { url: 'https://github.com/briand-app/briand', source: 'github' },
    ...(options?.includeIcons === false
      ? {}
      : { icons: [{ src: `${cleanBase}/favicon.svg`, mimeType: 'image/svg+xml' }] }),
    remotes: [
      {
        type: 'streamable-http',
        url: options?.resourceUrl ?? `${cleanBase}/mcp`,
        supportedProtocolVersions: [...SUPPORTED_MCP_VERSIONS],
      },
    ],
  };
}

function encodeUtf8Base64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

export interface PublicOAuthSetupBundle {
  mcpUrl: string;
  claudeCodeCommand: string;
  codexCommand: string;
  openCodeCommand: string;
  claudeWebSettingsUrl: string;
  chatGptWebSettingsUrl: string;
  cursorDeepLink: string;
  vscodeDeepLink: string;
}

export function buildPublicOAuthSetupBundle(baseUrl: string): PublicOAuthSetupBundle {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const mcpUrl = `${cleanBase}/mcp`;
  const cursorConfigBase64 = encodeUtf8Base64(JSON.stringify({ url: mcpUrl }));
  const vscodePayload = encodeURIComponent(JSON.stringify({ name: 'briand', type: 'http', url: mcpUrl }));
  return {
    mcpUrl,
    claudeCodeCommand: `claude mcp add --transport http briand ${mcpUrl}`,
    codexCommand: `codex mcp add briand --url ${mcpUrl}`,
    openCodeCommand: `opencode mcp add briand --url ${mcpUrl}`,
    claudeWebSettingsUrl: 'https://claude.ai/settings/connectors',
    chatGptWebSettingsUrl: 'https://chatgpt.com/#settings/Connectors',
    cursorDeepLink: `cursor://anysphere.cursor-deeplink/mcp/install?name=Briand&config=${cursorConfigBase64}`,
    vscodeDeepLink: `vscode:mcp/install?${vscodePayload}`,
  };
}
