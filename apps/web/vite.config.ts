import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { devServiceWorker } from './scripts/dev-service-worker.ts';

function validateConfidentialManifestPins(): Plugin {
  return {
    name: 'briand-validate-confidential-manifest-pins',
    configResolved(config) {
      if (config.command !== 'build' || config.mode !== 'production') return;
      const flag = process.env.VITE_CONFIDENTIAL_MODE;
      if (flag !== '1' && flag !== 'true') return;
      const raw = process.env.VITE_CONFIDENTIAL_MANIFEST_KEYS?.trim();
      if (!raw) {
        throw new Error(
          'Production confidential build requires VITE_CONFIDENTIAL_MANIFEST_KEYS with at least one pinned Ed25519 JWK.',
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

const isConfidentialBuild = process.env.VITE_CONFIDENTIAL_MODE === '1' || process.env.VITE_CONFIDENTIAL_MODE === 'true';

export default defineConfig({
  resolve: {
    alias:
      !isConfidentialBuild && !process.env.VITEST
        ? {
            '@briand/tdx-verifier': resolve('src/confidential/tdx-verifier-stub.ts'),
          }
        : undefined,
  },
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
      // public/manifest.webmanifest is copied to dist/ (and rewritten in dist-private/ by build-private.mjs)
      // with Cache-Control: no-cache, so omit it from Workbox precaching to avoid stale revision hashes.
      manifest: false,
      injectManifest: {
        // The browser Enbox SDK intentionally makes the application chunk larger
        // than Workbox's default 2 MiB limit. It must be part of the offline shell.
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        globPatterns: [
          'index.html',
          'theme.js',
          isConfidentialBuild ? 'assets/**/*.{js,css,woff2,svg,wasm}' : 'assets/**/*.{js,css,woff2,svg}',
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
    proxy: { '/api': 'http://127.0.0.1:3001' },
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
