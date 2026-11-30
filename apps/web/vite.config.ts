import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { devServiceWorker } from './scripts/dev-service-worker.ts';
import { microappPreviewRuntime } from './scripts/microapp-preview-runtime.ts';

export default defineConfig({
  plugins: [react(), devServiceWorker(), microappPreviewRuntime(), VitePWA({
    strategies: 'injectManifest',
    srcDir: 'src',
    filename: 'sw.ts',
    injectRegister: false,
    registerType: 'prompt',
    manifest: {
      id: '/',
      name: 'Briand',
      short_name: 'Briand',
      description: 'Your AI sidekick. Memories and data live in your own Enbox Node.',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      background_color: '#fbf8f2',
      theme_color: '#fbf8f2',
      icons: [
        { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
        { src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png', purpose: 'any' },
      ],
    },
    injectManifest: {
      // The browser Enbox SDK intentionally makes the application chunk larger
      // than Workbox's default 2 MiB limit. It must be part of the offline shell.
      maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
      globPatterns: ['index.html', 'theme.js', 'pcm-capture-worklet.js', 'microapp-renderer.js', 'assets/microapp-preview.html', 'assets/**/*.{js,css,woff2}', 'favicon.svg', 'manifest.webmanifest'],
      globIgnores: ['**/_worker.js', '**/_routes.json', '**/sw.js', '**/dev-sw.js', '**/api/**', '**/auth/**', '**/dwn/**', '**/*.map'],
    },
    devOptions: { enabled: false },
  })],
  // The wallet approval dialog loads on demand; pre-bundle what it uses so dev never reloads mid-approval.
  optimizeDeps: { include: ['@enbox/connect'] },
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:3001' } },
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
