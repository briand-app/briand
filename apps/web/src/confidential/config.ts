import type { PinnedManifestPublicKey, ReleaseManifestPayload } from '@briand/shared/confidential-attestation';
import {
  DEFAULT_PINNED_REKOR_LOGGING_KEYS,
  DEFAULT_PINNED_REKOR_LOGS,
  type PinnedRekorLogKey,
  type PinnedRekorLoggingKey,
} from '@briand/shared/rekor-proof';

export const PRIVATE_WEB_ORIGIN = 'https://private.briand.app';
export const PRIVATE_API_ORIGIN = 'https://private-api.briand.app';
export const PRIVATE_MCP_ORIGIN = 'https://private-mcp.briand.app';

let pinnedManifestKeysOverride: readonly PinnedManifestPublicKey[] | undefined;
let imageBuildTimeOverride: number | undefined;
let relayOriginOverride: string | undefined;
let mcpOriginOverride: string | undefined;
let expectedReleaseChannelOverride: ReleaseManifestPayload['channel'] | undefined;
let expectedTrustRootsSha256Override: string | undefined;
let pinnedRekorLogsOverride: readonly PinnedRekorLogKey[] | undefined;
let pinnedRekorLoggingKeysOverride: readonly PinnedRekorLoggingKey[] | undefined;
let keyLockerEnabledOverride: boolean | undefined;

const VALID_RELEASE_CHANNELS = new Set<ReleaseManifestPayload['channel']>([
  'private-experimental',
  'private-staging',
  'private-dev',
]);

function readEnvFlag(name: string): string | undefined {
  try {
    const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    return env?.[name];
  } catch {
    return undefined;
  }
}

export function getConfidentialApiOrigin(): string {
  if (relayOriginOverride !== undefined) return relayOriginOverride;
  const configured = readEnvFlag('VITE_PRIVATE_API_ORIGIN') || readEnvFlag('VITE_API_ORIGIN');
  if (configured?.trim()) return configured.trim().replace(/\/+$/, '');
  if (import.meta.env && import.meta.env.DEV) return '';
  return PRIVATE_API_ORIGIN;
}

export function setConfidentialApiOriginForTesting(origin: string | undefined): void {
  relayOriginOverride = origin === undefined ? undefined : origin.trim().replace(/\/+$/, '');
}

export function getConfidentialMcpOrigin(): string {
  if (mcpOriginOverride !== undefined) return mcpOriginOverride;
  const configured = readEnvFlag('VITE_PRIVATE_MCP_ORIGIN');
  return configured?.trim() ? configured.trim().replace(/\/+$/, '') : PRIVATE_MCP_ORIGIN;
}

export function setConfidentialMcpOriginForTesting(origin: string | undefined): void {
  mcpOriginOverride = origin === undefined ? undefined : origin.trim().replace(/\/+$/, '');
}

export function getConfidentialMcpUrl(): string {
  return `${getConfidentialMcpOrigin()}/mcp`;
}

export function getImageBuildTimeSeconds(): number {
  if (imageBuildTimeOverride !== undefined) return imageBuildTimeOverride;
  const raw = readEnvFlag('VITE_CONFIDENTIAL_IMAGE_BUILD_DATE');
  if (raw) {
    const parsed = /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : Math.floor(Date.parse(raw) / 1000);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  // Safe floor matching the initial confidential build release window.
  return Math.floor(Date.parse('2026-12-01T00:00:00Z') / 1000);
}

export function setImageBuildTimeForTesting(seconds: number | undefined): void {
  imageBuildTimeOverride = seconds;
}

export function getPinnedManifestKeys(): readonly PinnedManifestPublicKey[] {
  if (pinnedManifestKeysOverride !== undefined) return pinnedManifestKeysOverride;
  const raw = readEnvFlag('VITE_CONFIDENTIAL_MANIFEST_KEYS');
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is PinnedManifestPublicKey => {
      if (!item || typeof item !== 'object') return false;
      const entry = item as Partial<PinnedManifestPublicKey>;
      const jwk = entry.publicKeyJwk;
      return (
        typeof entry.keyId === 'string' &&
        entry.keyId.length > 0 &&
        Boolean(jwk) &&
        typeof jwk === 'object' &&
        jwk.kty === 'OKP' &&
        jwk.crv === 'Ed25519' &&
        typeof jwk.x === 'string' &&
        jwk.x.length > 0
      );
    });
  } catch {
    return [];
  }
}

export function setPinnedManifestKeysForTesting(keys: readonly PinnedManifestPublicKey[] | undefined): void {
  pinnedManifestKeysOverride = keys;
}

export function getBuildFingerprint(): string | undefined {
  const value = readEnvFlag('VITE_BUILD_FINGERPRINT')?.trim();
  return value || undefined;
}

export function getExpectedReleaseChannel(): ReleaseManifestPayload['channel'] {
  if (expectedReleaseChannelOverride !== undefined) return expectedReleaseChannelOverride;
  const raw = readEnvFlag('VITE_CONFIDENTIAL_RELEASE_CHANNEL')?.trim();
  if (raw && VALID_RELEASE_CHANNELS.has(raw as ReleaseManifestPayload['channel'])) {
    return raw as ReleaseManifestPayload['channel'];
  }
  return 'private-experimental';
}

export function setExpectedReleaseChannelForTesting(channel: ReleaseManifestPayload['channel'] | undefined): void {
  expectedReleaseChannelOverride = channel;
}

export function getExpectedTrustRootsSha256(): string | undefined {
  if (expectedTrustRootsSha256Override !== undefined) return expectedTrustRootsSha256Override;
  const raw = readEnvFlag('VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256')?.trim().toLowerCase();
  return raw || undefined;
}

export function setExpectedTrustRootsSha256ForTesting(sha256: string | undefined): void {
  expectedTrustRootsSha256Override = sha256 === undefined ? undefined : sha256.trim().toLowerCase();
}

export function getPinnedRekorLogs(): readonly PinnedRekorLogKey[] {
  if (pinnedRekorLogsOverride !== undefined) return pinnedRekorLogsOverride;
  return DEFAULT_PINNED_REKOR_LOGS;
}

export function setPinnedRekorLogsForTesting(logs: readonly PinnedRekorLogKey[] | undefined): void {
  pinnedRekorLogsOverride = logs;
}

export function getPinnedRekorLoggingKeys(): readonly PinnedRekorLoggingKey[] {
  if (pinnedRekorLoggingKeysOverride !== undefined) return pinnedRekorLoggingKeysOverride;
  const raw = readEnvFlag('VITE_CONFIDENTIAL_REKOR_LOGGING_KEYS');
  if (!raw?.trim()) return DEFAULT_PINNED_REKOR_LOGGING_KEYS;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is PinnedRekorLoggingKey => {
      if (!item || typeof item !== 'object') return false;
      const entry = item as Partial<PinnedRekorLoggingKey>;
      return (
        typeof entry.keyId === 'string' &&
        entry.keyId.length > 0 &&
        typeof entry.publicKeySpkiDerBase64 === 'string' &&
        entry.publicKeySpkiDerBase64.length > 0 &&
        entry.algorithm === 'ES256'
      );
    });
  } catch {
    return [];
  }
}

export function setPinnedRekorLoggingKeysForTesting(keys: readonly PinnedRekorLoggingKey[] | undefined): void {
  pinnedRekorLoggingKeysOverride = keys;
}

export function isKeyLockerEnabled(): boolean {
  if (keyLockerEnabledOverride !== undefined) return keyLockerEnabledOverride;
  return readEnvFlag('VITE_CONFIDENTIAL_KEY_LOCKER_ENABLED') === 'true';
}

export function setKeyLockerEnabledForTesting(enabled: boolean | undefined): void {
  keyLockerEnabledOverride = enabled;
}

/**
 * Non-content control routes and explicit opt-in feedback upload (`POST /v1/feedback`)
 * that may travel directly over HTTPS/WSS to `private-api.briand.app`.
 * Every content, inference, connector, job, review, policy, legacy feedback, usage, and record path
 * MUST traverse the verified end-to-end encrypted channel or `K_user`-encrypted queue.
 * Aligned 1:1 with `@cf-relay` (#12).
 */
const ALLOWED_CONFIDENTIAL_HTTP_PATHS: ReadonlyArray<RegExp> = [
  /^\/healthz$/,
  /^\/robots\.txt$/,
  /^\/api\/status$/,
  /^\/api\/auth\/(?:challenge|session|logout)$/,
  /^\/api\/onboarding\/storage-handoff(?:\/[A-Za-z0-9_-]{12,64}(?:\/claim)?)?$/,
  /^\/api\/entitlements\/redeem$/,
  /^\/api\/account\/overview$/,
  /^\/v1\/sessions$/,
  /^\/v1\/sessions\/[A-Za-z0-9._:-]+(?:\/(?:status|browser))?$/,
  /^\/v1\/queue\/(?:jobs|stream|purge)$/,
  /^\/v1\/queue\/jobs\/[A-Za-z0-9._:-]+$/,
  /^\/v1\/account\/key-locker-policy$/,
  /^\/v1\/feedback$/,
];

/** Plaintext routes strictly forbidden on `private.briand.app` (matches `@cf-relay` 410 list). */
const FORBIDDEN_PLAINTEXT_PATHS: ReadonlyArray<RegExp> = [
  /^\/api\/background(?:\/|$)/,
  /^\/api\/inference(?:\/|$)/,
  /^\/api\/connectors(?:\/|$)/,
  /^\/api\/feedback(?:\/|$)/,
  /^\/api\/usage(?:\/|$)/,
  /^\/api\/fleet(?:\/|$)/,
  /^\/api\/hooks(?:\/|$)/,
  /^\/api\/admin\/machines(?:\/|$)/,
  /^\/api\/snapshots(?:\/|$)/,
  /^\/internal(?:\/|$)/,
  /^\/share-target(?:\/|$)/,
];

export class ConfidentialEgressBlockedError extends Error {
  readonly code = 'CONFIDENTIAL_PLAINTEXT_BLOCKED';
  constructor(
    public readonly targetUrl: string,
    message?: string,
  ) {
    super(message ?? `Blocked unencrypted request in confidential mode: ${targetUrl}`);
    this.name = 'ConfidentialEgressBlockedError';
  }
}

function isProtectedApiHost(url: URL, currentOrigin?: string): boolean {
  if (currentOrigin && url.origin === currentOrigin) {
    return url.pathname.startsWith('/api/') || url.pathname.startsWith('/v1/') || url.pathname === '/share-target';
  }
  if (/(?:^|\.)briand\.app$/i.test(url.hostname)) {
    if (/^(?:api|private-api|admin|preview\.on)\.briand\.app$/i.test(url.hostname)) return true;
    if (/\.on\.briand\.app$/i.test(url.hostname)) return true;
  }
  const configured = getConfidentialApiOrigin();
  if (configured) {
    try {
      if (url.origin === new URL(configured).origin) return true;
    } catch {
      /* ignore invalid override */
    }
  }
  return false;
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]' || lower === '::1';
}

export function isConfidentialRequestAllowed(rawUrl: string, method = 'GET'): boolean {
  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : PRIVATE_WEB_ORIGIN;
  let url: URL;
  try {
    url = new URL(rawUrl, currentOrigin);
  } catch {
    return false;
  }
  if (!isProtectedApiHost(url, currentOrigin)) return true;

  const upperMethod = method.toUpperCase();
  if (url.pathname === '/share-target' && upperMethod !== 'GET') return false;
  if (FORBIDDEN_PLAINTEXT_PATHS.some(re => re.test(url.pathname))) return false;
  if (
    import.meta.env &&
    import.meta.env.DEV &&
    import.meta.env.VITE_DEV_MOCK_ATTESTATION === '1' &&
    isLoopbackHostname(url.hostname) &&
    upperMethod === 'GET' &&
    url.pathname === '/api/dev/attestation-config'
  ) {
    return true;
  }
  if (/^https?:$|^wss?:$/.test(url.protocol)) {
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/v1/')) {
      return ALLOWED_CONFIDENTIAL_HTTP_PATHS.some(re => re.test(url.pathname));
    }
  }
  // Never allow cross-origin fetches to *.on.briand.app.
  if (/\.on\.briand\.app$/i.test(url.hostname)) return false;
  return true;
}

export function assertConfidentialUrlAllowed(rawUrl: string, method = 'GET'): void {
  if (!isConfidentialRequestAllowed(rawUrl, method)) {
    throw new ConfidentialEgressBlockedError(rawUrl);
  }
}

export function isPrivateRelayHttpPath(apiPath: string): boolean {
  const normalized = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  const pathname = normalized.split('?')[0] ?? normalized;
  const candidate = pathname.startsWith('/v1/') || pathname === '/healthz' ? pathname : `/api${pathname}`;
  return ALLOWED_CONFIDENTIAL_HTTP_PATHS.some(re => re.test(candidate));
}

/**
 * Installs a defense-in-depth `window.fetch` guard in confidential mode so no
 * accidental library or caller can ever transmit plaintext API content or
 * `/share-target` POST bodies to Cloudflare.
 */
let egressGuardInstalled = false;
export function installConfidentialEgressGuard(): void {
  if (egressGuardInstalled || typeof window === 'undefined') return;
  const originalFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    assertConfidentialUrlAllowed(rawUrl, method);
    return originalFetch(input, init);
  };
  egressGuardInstalled = true;
}
