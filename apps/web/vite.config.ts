import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { devServiceWorker } from './scripts/dev-service-worker.ts';

const MIN_CONFIDENTIAL_IMAGE_BUILD_SECONDS = Math.floor(Date.parse('2026-12-01T00:00:00Z') / 1000);

function validateConfidentialManifestPins(): Plugin {
  return {
    name: 'briand-validate-confidential-manifest-pins',
    configResolved(config) {
      if (config.command !== 'build') return;
      if (process.env.VITE_DEV_MOCK_ATTESTATION?.trim()) {
        throw new Error(
          'Confidential web builds must never set VITE_DEV_MOCK_ATTESTATION (dev mock attestation is strictly forbidden in builds).',
        );
      }
      if (
        !config.isProduction ||
        config.env?.DEV === true ||
        (process.env.NODE_ENV && process.env.NODE_ENV !== 'production')
      ) {
        throw new Error(
          'Confidential web builds must run in production mode (NODE_ENV=production and config.isProduction=true).',
        );
      }
      if (process.env.ALLOW_UNPINNED_TRUST_ROOTS === '1') return;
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
      const raw = process.env.VITE_CONFIDENTIAL_MANIFEST_KEYS?.trim();
      if (!raw) {
        throw new Error(
          'Production confidential build requires VITE_CONFIDENTIAL_MANIFEST_KEYS with at least 2 distinct pinned Ed25519 JWKs (or set ALLOW_UNPINNED_TRUST_ROOTS=1 for local dev).',
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error('VITE_CONFIDENTIAL_MANIFEST_KEYS must be valid JSON.');
      }
      const distinctKeys = new Set<string>();
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const entry = item as { keyId?: unknown; publicKeyJwk?: Record<string, unknown> };
          const jwk = entry.publicKeyJwk;
          if (
            typeof entry.keyId === 'string' &&
            entry.keyId.length > 0 &&
            Boolean(jwk) &&
            typeof jwk === 'object' &&
            jwk.kty === 'OKP' &&
            jwk.crv === 'Ed25519' &&
            typeof jwk.x === 'string' &&
            jwk.x.length > 0
          ) {
            distinctKeys.add(jwk.x);
          }
        }
      }
      if (distinctKeys.size < 2) {
        throw new Error(
          'VITE_CONFIDENTIAL_MANIFEST_KEYS must contain at least 2 distinct valid Ed25519 JWK entries for 2-of-3 cosigning.',
        );
      }
    },
  };
}

export default defineConfig({
  plugins: [
    validateConfidentialManifestPins(),
    react(),
    devServiceWorker(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      injectRegister: false,
      registerType: 'prompt',
      // public/manifest.webmanifest is copied to dist/ (and finalized by build-private.mjs)
      // with Cache-Control: no-cache, so omit it from Workbox precaching to avoid stale revision hashes.
      manifest: false,
      injectManifest: {
        // The browser Enbox SDK and offline TDX WASM verifier make the application chunks larger
        // than Workbox's default 2 MiB limit. They must be part of the offline shell.
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        globPatterns: [
          'index.html',
          'theme.js',
          'assets/**/*.{js,css,woff2,svg,wasm}',
          'favicon.svg',
          'icon-192.png',
          'icon-512.png',
          'icon-maskable-512.png',
          'apple-touch-icon.png',
          'badge-96.png',
        ],
        globIgnores: [
          '**/_worker.js',
          '**/_routes.json',
          '**/sw.js',
          '**/dev-sw.js',
          '**/api/**',
          '**/auth/**',
          '**/dwn/**',
          '**/*.map',
        ],
      },
      devOptions: { enabled: false },
    }),
  ],
  // Discover lazy wallet, recurrence and page-reader dependencies before a user starts editing.
  // Otherwise Vite can reload every open tab on first use.
  optimizeDeps: {
    include: [
      '@enbox/connect',
      '@js-temporal/polyfill',
      'rrule/dist/esm/index.js',
      '@enbox/crdt/yjs1',
      '@enbox/crdt/enbox',
    ],
  },
  server: {
    port: 5173,
    fs: { allow: [resolve('../..')] },
    proxy: {
      '/api': 'http://127.0.0.1:3001',
      '/v1': { target: 'http://127.0.0.1:3001', ws: true },
      '/healthz': 'http://127.0.0.1:3001',
    },
    ...(process.env.BRIAND_DISABLE_FORWARD_CONSOLE === '1' ? { forwardConsole: false } : {}),
  },
  build: {
    outDir: 'dist',
    assetsInlineLimit: 0,
    rollupOptions: {
      input: {
        main: resolve('index.html'),
      },
    },
  },
});
