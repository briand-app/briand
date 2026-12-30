import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

async function hashDirectoryAssets(rootDir, currentDir = rootDir, out = {}) {
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = resolve(currentDir, entry.name);
    if (entry.isDirectory()) {
      await hashDirectoryAssets(rootDir, full, out);
      continue;
    }
    const rel = '/' + relative(rootDir, full).replace(/\\/g, '/');
    if (rel === '/.well-known/briand-build-manifest.json' || rel === '/_headers') continue;
    const bytes = await readFile(full);
    out[rel] = createHash('sha256').update(bytes).digest('hex');
  }
  return out;
}

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const MIN_CONFIDENTIAL_IMAGE_BUILD_SECONDS = Math.floor(Date.parse('2026-12-01T00:00:00Z') / 1000);
const FORBIDDEN_DEV_BUNDLE_MARKERS = ['devMockAttestation', '/api/dev/attestation-config', 'Synthetic dev quote'];

const REQUIRED_HEADER_DIRECTIVES = [
  'X-DNS-Prefetch-Control: off',
  'Referrer-Policy: no-referrer',
  'X-Frame-Options: DENY',
  "script-src 'self' 'wasm-unsafe-eval'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
];

async function validateHeadersFile(output) {
  const headersPath = resolve(output, '_headers');
  if (!existsSync(headersPath)) {
    throw new Error('Confidential static build is missing _headers (expected copy from apps/web/public/_headers).');
  }
  const headers = await readFile(headersPath, 'utf8');
  for (const directive of REQUIRED_HEADER_DIRECTIVES) {
    if (!headers.includes(directive)) {
      throw new Error(`Confidential _headers is missing required security directive: ${directive}`);
    }
  }
  if (/\.on\.briand\.app/i.test(headers)) {
    throw new Error('Confidential _headers must not reference *.on.briand.app.');
  }
  const cspLine = headers.split('\n').find(line => /^\s*Content-Security-Policy:/i.test(line)) ?? '';
  const scriptSrc = cspLine.match(/script-src[^;]*/i)?.[0] ?? '';
  if (/'unsafe-inline'|'unsafe-eval'/i.test(scriptSrc)) {
    throw new Error(`Confidential _headers script-src must not permit unsafe-inline/unsafe-eval: ${scriptSrc}`);
  }
}

async function validateManifestFile(output) {
  const manifestPath = resolve(output, 'manifest.webmanifest');
  if (!existsSync(manifestPath)) {
    throw new Error(
      'Confidential static build is missing manifest.webmanifest (expected copy from apps/web/public/manifest.webmanifest).',
    );
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if ('share_target' in manifest) {
    throw new Error('Confidential manifest.webmanifest must not declare share_target.');
  }
  if (manifest.launch_handler?.client_mode !== 'focus-existing') {
    throw new Error('Confidential manifest.webmanifest must set launch_handler.client_mode="focus-existing".');
  }
  if (manifest.name !== 'Private Briand' || manifest.short_name !== 'Private Briand') {
    throw new Error('Confidential manifest.webmanifest must declare name and short_name as "Private Briand".');
  }
}

async function validateEnboxAppFile(output) {
  const enboxAppPath = resolve(output, '.well-known', 'enbox-app');
  if (!existsSync(enboxAppPath)) {
    throw new Error(
      'Confidential static build is missing .well-known/enbox-app (expected copy from apps/web/public/.well-known/enbox-app).',
    );
  }
  const enboxApp = JSON.parse(await readFile(enboxAppPath, 'utf8'));
  if (
    !Array.isArray(enboxApp.redirectUris) ||
    enboxApp.redirectUris.length !== 1 ||
    enboxApp.redirectUris[0] !== 'https://private.briand.app/'
  ) {
    throw new Error('Confidential .well-known/enbox-app must list redirectUris: ["https://private.briand.app/"].');
  }
}

async function scanJsAssetsForDevMock(rootDir, currentDir = resolve(rootDir, 'assets')) {
  if (!existsSync(currentDir)) return;
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = resolve(currentDir, entry.name);
    if (entry.isDirectory()) {
      await scanJsAssetsForDevMock(rootDir, full);
      continue;
    }
    if (!entry.name.endsWith('.js')) continue;
    const contents = await readFile(full, 'utf8');
    for (const marker of FORBIDDEN_DEV_BUNDLE_MARKERS) {
      if (contents.includes(marker)) {
        const rel = '/' + relative(rootDir, full).replace(/\\/g, '/');
        throw new Error(
          `Refusing confidential static build: emitted bundle ${rel} contains forbidden dev mock marker "${marker}".`,
        );
      }
    }
  }
}

export async function finalizePrivateStaticBuild(output = resolve('dist')) {
  if (process.env.VITE_DEV_MOCK_ATTESTATION?.trim()) {
    throw new Error(
      'Confidential static builds must never set VITE_DEV_MOCK_ATTESTATION (dev mock attestation is strictly forbidden in builds).',
    );
  }
  if (process.env.NODE_ENV && process.env.NODE_ENV !== 'production') {
    throw new Error(
      `Confidential static builds require NODE_ENV=production (or unset), got "${process.env.NODE_ENV}".`,
    );
  }

  for (const forbidden of ['_worker.js', '_routes.json']) {
    if (existsSync(resolve(output, forbidden))) {
      throw new Error(`Pure static private.briand.app artifact must not contain ${forbidden}.`);
    }
  }

  await scanJsAssetsForDevMock(output);

  if (process.env.ALLOW_UNPINNED_TRUST_ROOTS !== '1') {
    const channel = process.env.VITE_CONFIDENTIAL_RELEASE_CHANNEL?.trim();
    if (channel && channel !== 'private-experimental') {
      throw new Error(
        `Production confidential builds only allow VITE_CONFIDENTIAL_RELEASE_CHANNEL="private-experimental" (got "${channel}").`,
      );
    }
    const rawBuildDate = process.env.VITE_CONFIDENTIAL_IMAGE_BUILD_DATE?.trim();
    if (rawBuildDate) {
      const parsedDate = /^\d+$/.test(rawBuildDate)
        ? Number(rawBuildDate)
        : Math.floor(Date.parse(rawBuildDate) / 1000);
      if (!Number.isFinite(parsedDate) || parsedDate < MIN_CONFIDENTIAL_IMAGE_BUILD_SECONDS) {
        throw new Error(
          `VITE_CONFIDENTIAL_IMAGE_BUILD_DATE ("${rawBuildDate}") must be a valid timestamp >= 2026-12-01T00:00:00Z (${MIN_CONFIDENTIAL_IMAGE_BUILD_SECONDS}).`,
        );
      }
    }
    const trustRootsPin = process.env.VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256?.trim() ?? '';
    if (!HEX_64_RE.test(trustRootsPin)) {
      throw new Error(
        'Production confidential web builds must set VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256 to the 64-hex trustRootsSha256 digest (SHA-256 of canonical JSON over manifestKeyId, manifestPublicKeyX, PK/KEK/DB DER SHA-256s, and tinfoilPinnedOrigin; or set ALLOW_UNPINNED_TRUST_ROOTS=1 for local dev).',
      );
    }
  }

  // Validate static security files copied from apps/web/public/ instead of overwriting them.
  await validateHeadersFile(output);
  await validateManifestFile(output);
  await validateEnboxAppFile(output);

  // Publish deterministic SHA-256 build fingerprint manifest for watchdog monitoring.
  const wellKnownDir = resolve(output, '.well-known');
  await mkdir(wellKnownDir, { recursive: true });
  const assets = await hashDirectoryAssets(output);
  const buildManifest = {
    version: 1,
    origin: 'https://private.briand.app',
    buildSha: process.env.BUILD_SHA || process.env.VITE_BUILD_FINGERPRINT || 'dev',
    builtAt: new Date().toISOString(),
    assets: Object.fromEntries(Object.entries(assets).sort(([a], [b]) => a.localeCompare(b))),
  };
  await writeFile(
    resolve(wellKnownDir, 'briand-build-manifest.json'),
    JSON.stringify(buildManifest, null, 2) + '\n',
    'utf8',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const outArg = process.argv[2] || 'dist';
  const outDir = resolve(outArg);
  await access(resolve(outDir, 'index.html'));
  await finalizePrivateStaticBuild(outDir);
  console.log(`Private Briand artifact ready in ${outArg} (pure static confidential frontend).`);
}
