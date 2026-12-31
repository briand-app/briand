#!/usr/bin/env node
/**
 * Public end-to-end cryptographic verifier for live Confidential Briand (`https://private.briand.app`).
 *
 * Verifies against public keys pinned in this repository (`@briand/shared` and `infra/tdx-image/setup-guest.sh`):
 *   1. Strict CSP, HSTS, Referrer-Policy, X-Frame-Options, and no-transform cache headers on `/`.
 *   2. Ed25519 signature of `/.well-known/briand-build-manifest.json` + SHA-256 of served `/index.html`,
 *      referenced JS/CSS assets (or every served asset with `--all-assets`), and all 3 release manifests.
 *   3. 2-of-3 Ed25519 cosignatures, Custom UEFI Secure Boot policy, `trustRootsSha256` pin, and offline
 *      Sigstore Rekor v1 transparency proofs (C2SP checkpoint + SET) for all 3 TDX enclave roles
 *      (`worker`, `key-locker`, `mcp-ingress`).
 *
 * Usage:
 *   bun run verify:live [--origin https://private.briand.app] [--all-assets] [--skip-rekor-cooling-off] [--json]
 */

import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_PINNED_MANIFEST_KEYS,
  type PinnedManifestPublicKey,
  PRODUCTION_MIN_MANIFEST_SIGNATURES,
  type ReleaseManifestRole,
  type SignedReleaseManifest,
  verifySignedReleaseManifest,
} from '@briand/shared/confidential-attestation';
import { DEFAULT_PINNED_REKOR_LOGGING_KEYS, DEFAULT_PINNED_REKOR_LOGS } from '@briand/shared/rekor-proof';

export const BUILD_MANIFEST_DOMAIN = 'briand-build-manifest-v1';
export const DEFAULT_ORIGIN = 'https://private.briand.app';

const HEX_64_RE = /^[a-f0-9]{64}$/;
const BUILD_SHA_RE = /^[a-f0-9]{7,64}$/;
const SAFE_KEY_ID_RE = /^[a-zA-Z0-9._:-]{3,64}$/;
const BASE64URL_SIG_RE = /^[A-Za-z0-9_-]{43,512}$/;
const SAFE_ASSET_PATH_RE = /^\/[A-Za-z0-9._/\-]{1,256}$/;
// Paths not served directly from static dist bytes on private.briand.app:
// Cloudflare Assets strips `_headers`/`_redirects`, and the edge Worker synthesizes a strict `Disallow: /` `/robots.txt`.
const NON_STATIC_EDGE_PATHS = new Set(['/_headers', '/_redirects', '/robots.txt']);

export const RELEASE_MANIFEST_TARGETS: ReadonlyArray<{ role: ReleaseManifestRole; path: string }> = [
  { role: 'worker', path: '/.well-known/briand-release-manifest.json' },
  { role: 'key-locker', path: '/.well-known/briand-key-locker-release-manifest.json' },
  { role: 'mcp-ingress', path: '/.well-known/briand-mcp-ingress-release-manifest.json' },
];

export interface BuildFingerprintManifest {
  version: 1;
  origin: string;
  buildSha: string;
  builtAt: string;
  manifestKeyId: string;
  signature: string;
  assets: Record<string, string>;
  releaseManifestSha256?: string;
}

export interface VerifiedReleaseSummary {
  role: ReleaseManifestRole;
  path: string;
  releaseId: string;
  buildFingerprint: string;
  trustRootsSha256: string;
  verifiedKeyIds: string[];
  mrTd: string;
  rtMr0: string;
  rtMr1: string;
  rtMr2: string;
  rekorLogIndex: number | null;
  rekorIntegratedTime: string | null;
  rekorSearchUrl: string | null;
  expiresAt: string;
}

export interface LiveVerificationReport {
  ok: true;
  origin: string;
  verifiedAt: string;
  headers: {
    csp: string;
    cacheControl: string;
    hsts: string;
    referrerPolicy: string;
    xFrameOptions: string;
  };
  buildManifest: {
    buildSha: string;
    builtAt: string;
    manifestKeyId: string;
    totalSignedAssets: number;
    verifiedAssetsCount: number;
  };
  trustRootsSha256: string;
  releases: VerifiedReleaseSummary[];
}

export interface VerifyLiveOptions {
  origin?: string;
  allAssets?: boolean;
  skipRekorCoolingOff?: boolean;
  expectedTrustRootsSha256?: string;
  pinnedManifestKeys?: readonly PinnedManifestPublicKey[];
  fetchImpl?: typeof fetch;
  nowSeconds?: number;
  timeoutMs?: number;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter(k => record[k] !== undefined)
    .sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function readPinnedTrustRootsFromGuestSetup(repoRoot?: string): string {
  const root = repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const setupPath = resolve(root, 'infra/tdx-image/setup-guest.sh');
  const content = readFileSync(setupPath, 'utf8');
  const matches = [...content.matchAll(/BRIAND_EXPECTED_TRUST_ROOTS_SHA256=([a-f0-9]{64})/g)].map(m => m[1]!);
  if (matches.length === 0) {
    throw new Error(`Could not find BRIAND_EXPECTED_TRUST_ROOTS_SHA256 pin in ${setupPath}`);
  }
  const unique = new Set(matches);
  if (unique.size !== 1) {
    throw new Error(
      `Inconsistent BRIAND_EXPECTED_TRUST_ROOTS_SHA256 values in ${setupPath}: ${[...unique].join(', ')}`,
    );
  }
  return matches[0]!;
}

export function verifyBuildManifestSignature(
  raw: unknown,
  expectedOrigin: string,
  pinnedKeys: readonly PinnedManifestPublicKey[] = DEFAULT_PINNED_MANIFEST_KEYS,
): BuildFingerprintManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Build manifest must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  const allowedKeys = new Set([
    'version',
    'origin',
    'buildSha',
    'builtAt',
    'manifestKeyId',
    'signature',
    'assets',
    'releaseManifestSha256',
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) throw new Error(`Build manifest contains unexpected field "${key}".`);
  }
  if (obj.version !== 1) throw new Error(`Unsupported build manifest version: ${String(obj.version)}.`);
  if (obj.origin !== expectedOrigin) {
    throw new Error(`Build manifest origin mismatch: expected "${expectedOrigin}", got "${String(obj.origin)}".`);
  }
  if (typeof obj.buildSha !== 'string' || !BUILD_SHA_RE.test(obj.buildSha)) {
    throw new Error('Build manifest has invalid buildSha.');
  }
  if (typeof obj.builtAt !== 'string' || Number.isNaN(Date.parse(obj.builtAt))) {
    throw new Error('Build manifest has invalid builtAt timestamp.');
  }
  if (typeof obj.manifestKeyId !== 'string' || !SAFE_KEY_ID_RE.test(obj.manifestKeyId)) {
    throw new Error('Build manifest has invalid manifestKeyId.');
  }
  if (typeof obj.signature !== 'string' || !BASE64URL_SIG_RE.test(obj.signature)) {
    throw new Error('Build manifest has invalid signature encoding.');
  }
  if (
    obj.releaseManifestSha256 !== undefined &&
    (typeof obj.releaseManifestSha256 !== 'string' || !HEX_64_RE.test(obj.releaseManifestSha256))
  ) {
    throw new Error('Build manifest has invalid releaseManifestSha256.');
  }
  if (!obj.assets || typeof obj.assets !== 'object' || Array.isArray(obj.assets)) {
    throw new Error('Build manifest assets must be an object.');
  }
  const entries = Object.entries(obj.assets as Record<string, unknown>);
  if (entries.length === 0 || entries.length > 2000) {
    throw new Error(`Build manifest asset count out of bounds (${entries.length}).`);
  }
  const assets: Record<string, string> = {};
  for (const [assetPath, digest] of entries) {
    if (
      !SAFE_ASSET_PATH_RE.test(assetPath) ||
      assetPath.includes('..') ||
      assetPath.includes('//') ||
      typeof digest !== 'string' ||
      !HEX_64_RE.test(digest)
    ) {
      throw new Error(`Build manifest contains invalid asset entry "${assetPath}".`);
    }
    assets[assetPath] = digest;
  }

  const pinned = pinnedKeys.find(k => k.keyId === obj.manifestKeyId);
  if (!pinned || pinned.publicKeyJwk.kty !== 'OKP' || pinned.publicKeyJwk.crv !== 'Ed25519') {
    throw new Error(`Build manifest signed by untrusted keyId "${obj.manifestKeyId}".`);
  }

  const { signature, ...payload } = obj;
  const message = Buffer.from(`${BUILD_MANIFEST_DOMAIN}\0${canonicalJson(payload)}`, 'utf8');
  const sigBytes = Buffer.from(signature as string, 'base64url');
  if (sigBytes.length !== 64) {
    throw new Error(`Build manifest Ed25519 signature must be 64 bytes (got ${sigBytes.length}).`);
  }
  const publicKey = createPublicKey({ key: pinned.publicKeyJwk, format: 'jwk' });
  if (!cryptoVerify(null, message, publicKey, sigBytes)) {
    throw new Error(`Build manifest Ed25519 signature verification failed for keyId "${obj.manifestKeyId}".`);
  }

  return {
    version: 1,
    origin: obj.origin as string,
    buildSha: obj.buildSha,
    builtAt: obj.builtAt,
    manifestKeyId: obj.manifestKeyId,
    signature: obj.signature,
    assets,
    ...(typeof obj.releaseManifestSha256 === 'string' ? { releaseManifestSha256: obj.releaseManifestSha256 } : {}),
  };
}

export interface HtmlAssetRef {
  assetPath: string;
  fetchUrl: string;
}

const NON_ASSET_LINK_RELS = new Set([
  'canonical',
  'preconnect',
  'dns-prefetch',
  'alternate',
  'prev',
  'next',
  'author',
  'license',
  'help',
  'pingback',
  'search',
]);

export function parseCspDirectives(csp: string): Map<string, string> {
  const directives = new Map<string, string>();
  for (const rawPart of csp.split(';')) {
    const trimmed = rawPart.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/\s+/);
    const name = tokens[0]!.toLowerCase();
    const value = tokens.slice(1).join(' ');
    if (directives.has(name)) {
      throw new Error(`CSP on / contains duplicate "${name}" directive.`);
    }
    directives.set(name, value);
  }
  return directives;
}

export function parseHstsMaxAge(hsts: string): number {
  let maxAge: number | null = null;
  for (const rawPart of hsts.split(';')) {
    const trimmed = rawPart.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    const name = (eqIdx >= 0 ? trimmed.slice(0, eqIdx) : trimmed).trim().toLowerCase();
    if (name !== 'max-age') continue;
    if (maxAge !== null) {
      throw new Error(`Strict-Transport-Security on / contains duplicate max-age directive: "${hsts}".`);
    }
    if (eqIdx < 0) {
      throw new Error(`Strict-Transport-Security on / has malformed max-age directive: "${hsts}".`);
    }
    let rawValue = trimmed.slice(eqIdx + 1).trim();
    if (rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2) {
      rawValue = rawValue.slice(1, -1);
    }
    if (!/^\d+$/.test(rawValue)) {
      throw new Error(`Strict-Transport-Security on / has invalid max-age value: "${hsts}".`);
    }
    maxAge = Number(rawValue);
  }
  if (maxAge === null || !Number.isSafeInteger(maxAge) || maxAge <= 0) {
    throw new Error(`Strict-Transport-Security on / must specify a positive max-age (> 0). Got: "${hsts}".`);
  }
  return maxAge;
}

export function validateSecurityHeaders(headers: Headers): LiveVerificationReport['headers'] {
  const csp = (headers.get('content-security-policy') ?? '').trim();
  const cacheControl = (headers.get('cache-control') ?? '').trim();
  const hsts = (headers.get('strict-transport-security') ?? '').trim();
  const referrerPolicy = (headers.get('referrer-policy') ?? '').trim();
  const xFrameOptions = (headers.get('x-frame-options') ?? '').trim();

  if (!csp) throw new Error('Missing Content-Security-Policy header on /.');
  const directives = parseCspDirectives(csp);
  const expectedDirectives: ReadonlyArray<[string, string]> = [
    ['script-src', "'self' 'wasm-unsafe-eval'"],
    ['frame-src', "'none'"],
    ['frame-ancestors', "'none'"],
    ['object-src', "'none'"],
    ['base-uri', "'self'"],
    ['form-action', "'self'"],
  ];
  for (const [name, expected] of expectedDirectives) {
    const actual = directives.get(name);
    if (actual !== expected) {
      throw new Error(`CSP directive "${name}" on / must be "${expected}", got "${actual ?? '<missing>'}".`);
    }
  }
  if (!cacheControl.toLowerCase().includes('no-cache') || !cacheControl.toLowerCase().includes('no-transform')) {
    throw new Error(`Cache-Control on / must include "no-cache" and "no-transform". Got: "${cacheControl}".`);
  }
  parseHstsMaxAge(hsts);
  if (referrerPolicy.toLowerCase() !== 'no-referrer') {
    throw new Error(`Referrer-Policy on / must be "no-referrer". Got: "${referrerPolicy}".`);
  }
  if (xFrameOptions.toUpperCase() !== 'DENY') {
    throw new Error(`X-Frame-Options on / must be "DENY". Got: "${xFrameOptions}".`);
  }

  return { csp, cacheControl, hsts, referrerPolicy, xFrameOptions };
}

const HTML_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  sol: '/',
  colon: ':',
  quest: '?',
  num: '#',
  equals: '=',
  percnt: '%',
  plus: '+',
};

function decodeHtmlAttr(raw: string): string {
  return raw.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (full, hex, dec, named) => {
    if (hex) {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    if (dec) {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    const mapped = named ? HTML_NAMED_ENTITIES[named.toLowerCase()] : undefined;
    return mapped ?? full;
  });
}

function readHtmlAttr(tagAttrs: string, attrName: string): string | null {
  const re = new RegExp(`(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, 'i');
  const match = re.exec(tagAttrs);
  const raw = match ? (match[1] ?? match[2] ?? match[3] ?? null) : null;
  return raw === null ? null : decodeHtmlAttr(raw);
}

export function extractHtmlAssetRefs(html: string, documentUrl: string): HtmlAssetRef[] {
  const docBase = new URL(documentUrl);
  const stripped = html.replace(/<!--[\s\S]*?-->/g, '');

  // Honor the first <base href="..."> per WHATWG HTML spec.
  let effectiveBase = docBase;
  for (const match of stripped.matchAll(/<base\b([^>]*)>/gi)) {
    const rawBaseHref = readHtmlAttr(match[1] ?? '', 'href');
    if (rawBaseHref === null) continue;
    try {
      effectiveBase = new URL(rawBaseHref.trim(), docBase);
    } catch {
      // Malformed <base href> falls back to document URL.
    }
    break;
  }

  const byFetchUrl = new Map<string, HtmlAssetRef>();
  const tagRe = /<(script|link)\b([^>]*)>/gi;
  for (const match of stripped.matchAll(tagRe)) {
    const tagName = match[1]!.toLowerCase();
    const attrs = match[2] ?? '';
    let rawRef: string | null = null;
    if (tagName === 'script') {
      rawRef = readHtmlAttr(attrs, 'src');
    } else {
      const relTokens = (readHtmlAttr(attrs, 'rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      if (relTokens.length > 0 && relTokens.every(token => NON_ASSET_LINK_RELS.has(token))) {
        continue;
      }
      rawRef = readHtmlAttr(attrs, 'href');
    }
    if (!rawRef) continue;
    let resolved: URL;
    try {
      resolved = new URL(rawRef.trim(), effectiveBase);
    } catch {
      continue;
    }
    if (resolved.origin !== docBase.origin) continue;
    if (resolved.pathname === '/' || !SAFE_ASSET_PATH_RE.test(resolved.pathname)) continue;
    resolved.hash = '';
    const fetchUrl = resolved.href;
    if (!byFetchUrl.has(fetchUrl)) {
      byFetchUrl.set(fetchUrl, { assetPath: resolved.pathname, fetchUrl });
    }
  }
  return [...byFetchUrl.values()].sort((a, b) => a.fetchUrl.localeCompare(b.fetchUrl));
}

async function fetchBytes(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<{ bytes: Uint8Array; headers: Headers }> {
  const res = await fetchImpl(url, {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`GET ${url} returned HTTP ${res.status}.`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { bytes, headers: res.headers };
}

export async function verifyLiveProduction(options: VerifyLiveOptions = {}): Promise<LiveVerificationReport> {
  const origin = (options.origin ?? DEFAULT_ORIGIN).trim().replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const pinnedManifestKeys = options.pinnedManifestKeys ?? DEFAULT_PINNED_MANIFEST_KEYS;
  const expectedTrustRootsSha256 = (options.expectedTrustRootsSha256 ?? readPinnedTrustRootsFromGuestSetup())
    .trim()
    .toLowerCase();
  if (!HEX_64_RE.test(expectedTrustRootsSha256)) {
    throw new Error(`Invalid expectedTrustRootsSha256: "${expectedTrustRootsSha256}".`);
  }

  // 1. Fetch `/` and validate HTML security headers
  const rootRes = await fetchBytes(fetchImpl, `${origin}/`, timeoutMs);
  const contentType = (rootRes.headers.get('content-type') ?? '').toLowerCase();
  if (!contentType.includes('text/html')) {
    throw new Error(`GET ${origin}/ returned unexpected Content-Type "${contentType}".`);
  }
  const verifiedHeaders = validateSecurityHeaders(rootRes.headers);
  const rootHtml = Buffer.from(rootRes.bytes).toString('utf8');

  // 2. Fetch and cryptographically verify `/.well-known/briand-build-manifest.json`
  const buildManifestRes = await fetchBytes(fetchImpl, `${origin}/.well-known/briand-build-manifest.json`, timeoutMs);
  let buildManifestRaw: unknown;
  try {
    buildManifestRaw = JSON.parse(Buffer.from(buildManifestRes.bytes).toString('utf8'));
  } catch {
    throw new Error('Failed to parse /.well-known/briand-build-manifest.json as JSON.');
  }
  const buildManifest = verifyBuildManifestSignature(buildManifestRaw, origin, pinnedManifestKeys);

  // Verify `/index.html` digest against signed build manifest
  const expectedIndexHash = buildManifest.assets['/index.html'];
  if (!expectedIndexHash) {
    throw new Error('Build manifest is missing /index.html digest.');
  }
  const actualIndexHash = sha256Hex(rootRes.bytes);
  if (actualIndexHash !== expectedIndexHash) {
    throw new Error(`Live /index.html SHA-256 mismatch: expected ${expectedIndexHash}, got ${actualIndexHash}.`);
  }

  const verifiedAssets = new Set<string>(['/index.html']);

  const releasePathsSet = new Set(RELEASE_MANIFEST_TARGETS.map(t => t.path));

  // Always verify every same-origin asset referenced by `/index.html` (preserving query strings)
  // and fail closed if any referenced asset is absent from the signed build manifest.
  const htmlRefs = extractHtmlAssetRefs(rootHtml, `${origin}/`);
  for (const ref of htmlRefs) {
    if (releasePathsSet.has(ref.assetPath)) continue;
    const expectedDigest = Object.hasOwn(buildManifest.assets, ref.assetPath)
      ? buildManifest.assets[ref.assetPath]
      : undefined;
    if (!expectedDigest) {
      throw new Error(`Referenced asset "${ref.assetPath}" is missing from signed build manifest.`);
    }
    const assetRes = await fetchBytes(fetchImpl, ref.fetchUrl, timeoutMs);
    const actualDigest = sha256Hex(assetRes.bytes);
    if (actualDigest !== expectedDigest) {
      throw new Error(`Live asset ${ref.assetPath} SHA-256 mismatch: expected ${expectedDigest}, got ${actualDigest}.`);
    }
    verifiedAssets.add(ref.assetPath);
  }

  // With `--all-assets`, also download and hash every remaining served file in the signed build manifest.
  if (options.allAssets) {
    for (const assetPath of Object.keys(buildManifest.assets)) {
      if (
        assetPath === '/index.html' ||
        NON_STATIC_EDGE_PATHS.has(assetPath) ||
        releasePathsSet.has(assetPath) ||
        verifiedAssets.has(assetPath)
      ) {
        continue;
      }
      const expectedDigest = buildManifest.assets[assetPath]!;
      const assetRes = await fetchBytes(fetchImpl, `${origin}${assetPath}`, timeoutMs);
      const actualDigest = sha256Hex(assetRes.bytes);
      if (actualDigest !== expectedDigest) {
        throw new Error(`Live asset ${assetPath} SHA-256 mismatch: expected ${expectedDigest}, got ${actualDigest}.`);
      }
      verifiedAssets.add(assetPath);
    }
  }

  // 3. Fetch and verify all 3 signed TDX release manifests (2-of-3 Ed25519 + Custom UEFI + Rekor v1 proof)
  const releases: VerifiedReleaseSummary[] = [];
  for (const target of RELEASE_MANIFEST_TARGETS) {
    const manifestRes = await fetchBytes(fetchImpl, `${origin}${target.path}`, timeoutMs);
    const manifestHash = sha256Hex(manifestRes.bytes);
    const expectedAssetHash = buildManifest.assets[target.path];
    if (expectedAssetHash && manifestHash !== expectedAssetHash) {
      throw new Error(
        `Live ${target.path} SHA-256 mismatch against build manifest: expected ${expectedAssetHash}, got ${manifestHash}.`,
      );
    }
    if (expectedAssetHash) verifiedAssets.add(target.path);
    if (target.role === 'worker' && buildManifest.releaseManifestSha256) {
      if (manifestHash !== buildManifest.releaseManifestSha256) {
        throw new Error(
          `Live worker release manifest SHA-256 mismatch against build manifest releaseManifestSha256: expected ${buildManifest.releaseManifestSha256}, got ${manifestHash}.`,
        );
      }
    }

    let signedManifest: SignedReleaseManifest;
    try {
      signedManifest = JSON.parse(Buffer.from(manifestRes.bytes).toString('utf8')) as SignedReleaseManifest;
    } catch {
      throw new Error(`Failed to parse ${target.path} as JSON.`);
    }

    const result = await verifySignedReleaseManifest(signedManifest, pinnedManifestKeys, {
      expectedChannel: 'private-experimental',
      expectedRole: target.role,
      expectedTrustRootsSha256,
      minSignatures: PRODUCTION_MIN_MANIFEST_SIGNATURES,
      pinnedRekorLogs: DEFAULT_PINNED_REKOR_LOGS,
      pinnedRekorLoggingKeys: DEFAULT_PINNED_REKOR_LOGGING_KEYS,
      requireRekorCoolingOff: !options.skipRekorCoolingOff,
      ...(options.nowSeconds !== undefined ? { nowSeconds: options.nowSeconds } : {}),
    });
    if (!result.ok) {
      throw new Error(`${target.role} release manifest verification failed [${result.code}]: ${result.reason}`);
    }

    const rekorLogIndex =
      typeof signedManifest.transparencyProof?.logIndex === 'number' ? signedManifest.transparencyProof.logIndex : null;
    releases.push({
      role: target.role,
      path: target.path,
      releaseId: result.payload.releaseId,
      buildFingerprint: result.payload.buildFingerprint,
      trustRootsSha256: result.payload.trustRootsSha256,
      verifiedKeyIds: result.verifiedKeyIds,
      mrTd: result.payload.measurements.mrTd,
      rtMr0: result.payload.measurements.rtMr0 ?? '',
      rtMr1: result.payload.measurements.rtMr1 ?? '',
      rtMr2: result.payload.measurements.rtMr2 ?? '',
      rekorLogIndex,
      rekorIntegratedTime:
        result.rekorIntegratedTimeSeconds !== undefined
          ? new Date(result.rekorIntegratedTimeSeconds * 1000).toISOString()
          : null,
      rekorSearchUrl: rekorLogIndex !== null ? `https://search.sigstore.dev/?logIndex=${rekorLogIndex}` : null,
      expiresAt: new Date(result.payload.expiresAtSeconds * 1000).toISOString(),
    });
  }

  return {
    ok: true,
    origin,
    verifiedAt: new Date((options.nowSeconds ?? Math.floor(Date.now() / 1000)) * 1000).toISOString(),
    headers: verifiedHeaders,
    buildManifest: {
      buildSha: buildManifest.buildSha,
      builtAt: buildManifest.builtAt,
      manifestKeyId: buildManifest.manifestKeyId,
      totalSignedAssets: Object.keys(buildManifest.assets).length,
      verifiedAssetsCount: verifiedAssets.size,
    },
    trustRootsSha256: expectedTrustRootsSha256,
    releases,
  };
}

function formatHumanReport(report: LiveVerificationReport): string {
  const lines: string[] = [
    `Briand live production verification PASSED (${report.origin})`,
    `Verified at:   ${report.verifiedAt}`,
    `Trust roots:   ${report.trustRootsSha256}`,
    '',
    '1. Security headers (/)',
    `   CSP:             OK (frame-src 'none', frame-ancestors 'none', wasm-unsafe-eval only)`,
    `   Cache-Control:   ${report.headers.cacheControl}`,
    `   HSTS:            ${report.headers.hsts}`,
    `   Referrer-Policy: ${report.headers.referrerPolicy}`,
    `   X-Frame-Options: ${report.headers.xFrameOptions}`,
    '',
    '2. Signed build fingerprint manifest (/.well-known/briand-build-manifest.json)',
    `   Build SHA:       ${report.buildManifest.buildSha} (built ${report.buildManifest.builtAt})`,
    `   Signed by:       ${report.buildManifest.manifestKeyId} (Ed25519 verified)`,
    `   Assets checked:  ${report.buildManifest.verifiedAssetsCount} of ${report.buildManifest.totalSignedAssets} signed files`,
    '',
    '3. Signed Intel TDX enclave release manifests (2-of-3 Ed25519 + Custom UEFI + Rekor v1)',
  ];

  for (const rel of report.releases) {
    lines.push(`   [${rel.role}] ${rel.releaseId}`);
    lines.push(`     Cosigners: ${rel.verifiedKeyIds.join(', ')}`);
    lines.push(`     MRTD:      ${rel.mrTd.slice(0, 24)}…`);
    lines.push(`     RTMR[0-2]: ${rel.rtMr0.slice(0, 12)}… / ${rel.rtMr1.slice(0, 12)}… / ${rel.rtMr2.slice(0, 12)}…`);
    if (rel.rekorLogIndex !== null) {
      lines.push(`     Rekor:     logIndex ${rel.rekorLogIndex} (${rel.rekorIntegratedTime})`);
      lines.push(`                ${rel.rekorSearchUrl}`);
    }
    lines.push(`     Expires:   ${rel.expiresAt}`);
  }

  lines.push('');
  lines.push('To reproduce any enclave image from source:');
  for (const rel of report.releases) {
    lines.push(`  ./infra/tdx-image/verify-repro.sh --role ${rel.role} --ref ${rel.buildFingerprint}`);
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    options: {
      origin: { type: 'string' },
      'trust-roots': { type: 'string' },
      'all-assets': { type: 'boolean', default: false },
      'skip-rekor-cooling-off': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (parsed.values.help) {
    console.log(
      [
        'Usage: bun run verify:live [options]',
        '',
        'Options:',
        `  --origin <url>            Target origin (default: ${DEFAULT_ORIGIN})`,
        '  --trust-roots <hex>       Override expected 64-hex trustRootsSha256 (default: infra/tdx-image/setup-guest.sh)',
        '  --all-assets              Download and hash every asset in briand-build-manifest.json',
        '  --skip-rekor-cooling-off  Skip the 10-minute Rekor cooling-off age check (still verifies C2SP + SET)',
        '  --json                    Print structured JSON output',
      ].join('\n'),
    );
    return;
  }

  const report = await verifyLiveProduction({
    origin: parsed.values.origin,
    expectedTrustRootsSha256: parsed.values['trust-roots'],
    allAssets: parsed.values['all-assets'],
    skipRekorCoolingOff: parsed.values['skip-rekor-cooling-off'],
  });

  if (parsed.values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHumanReport(report));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(`Verification FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
