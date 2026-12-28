import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PRIVATE_CSP =
  "default-src 'self'; img-src 'self' data: blob: https://wallet.enbox.id; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https: wss:; worker-src 'self' blob:; font-src 'self'; frame-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'";

/** Headers aligned 1:1 with `@cf-relay` (#12) for `private.briand.app`. */
export const PRIVATE_HEADERS_FILE = `/*
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  Permissions-Policy: geolocation=(), payment=(), usb=(), microphone=(self)
  X-Content-Type-Options: nosniff
  X-DNS-Prefetch-Control: off
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
  Cross-Origin-Opener-Policy: same-origin-allow-popups
  X-Robots-Tag: noindex, nofollow
  Content-Security-Policy: ${PRIVATE_CSP}

/assets/*
  Cache-Control: public, max-age=31536000, immutable

/sw.js
  Cache-Control: no-cache
  Service-Worker-Allowed: /

/manifest.webmanifest
  Cache-Control: no-cache

/.well-known/enbox-app
  Content-Type: application/json; charset=utf-8
  Access-Control-Allow-Origin: *
  Cache-Control: public, max-age=300

/.well-known/briand-build-manifest.json
  Content-Type: application/json; charset=utf-8
  Access-Control-Allow-Origin: *
  Cache-Control: no-cache
`;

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

export async function finalizePrivateStaticBuild(output = resolve('dist-private')) {
  for (const forbidden of ['_worker.js', '_routes.json']) {
    if (existsSync(resolve(output, forbidden))) {
      throw new Error(`Pure static private.briand.app artifact must not contain ${forbidden}.`);
    }
  }

  if (process.env.ALLOW_UNPINNED_TRUST_ROOTS !== '1') {
    const trustRootsPin = process.env.VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256?.trim() ?? '';
    if (!HEX_64_RE.test(trustRootsPin)) {
      throw new Error(
        'Production confidential web builds must set VITE_CONFIDENTIAL_TRUST_ROOTS_SHA256 to the 64-hex trustRootsSha256 digest (SHA-256 of canonical JSON over manifestKeyId, manifestPublicKeyX, PK/KEK/DB DER SHA-256s, and tinfoilPinnedOrigin; or set ALLOW_UNPINNED_TRUST_ROOTS=1 for local dev).',
      );
    }
  }

  // Emit strict headers isolating frame-src from *.on.briand.app and disabling DNS prefetch.
  await writeFile(resolve(output, '_headers'), PRIVATE_HEADERS_FILE, 'utf8');

  // Rewrite manifest.webmanifest to remove edge-POST share_target (PWA share drafts stay strictly local)
  // and enable single-window focus-existing only on private.briand.app (where share_target is absent).
  const manifestPath = resolve(output, 'manifest.webmanifest');
  const rawManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  delete rawManifest.share_target;
  rawManifest.launch_handler = { client_mode: 'focus-existing' };
  rawManifest.name = 'Private Briand';
  rawManifest.short_name = 'Private Briand';
  rawManifest.description = 'Confidential AI workspace on Enbox and verified Intel TDX enclaves.';
  await writeFile(manifestPath, JSON.stringify(rawManifest, null, 2) + '\n', 'utf8');

  // Point .well-known/enbox-app exclusively to private.briand.app.
  const wellKnownDir = resolve(output, '.well-known');
  await mkdir(wellKnownDir, { recursive: true });
  await writeFile(
    resolve(wellKnownDir, 'enbox-app'),
    JSON.stringify({ redirectUris: ['https://private.briand.app/'] }, null, 2) + '\n',
    'utf8',
  );

  // Publish deterministic SHA-256 build fingerprint manifest for watchdog monitoring.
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
  await finalizePrivateStaticBuild();
  console.log('Private Briand artifact ready in dist-private (pure static confidential frontend).');
}
