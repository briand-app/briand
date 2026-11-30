import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { transform } from 'esbuild';
import type { Plugin } from 'vite';
import { MICROAPP_TEMPLATE_DIR } from '@briand/microapp-runtime';

export const PREVIEW_CSP =
  "default-src 'none'; script-src 'self' blob:; style-src 'unsafe-inline' https:; font-src data: https:; connect-src https:; img-src data: blob: https:; media-src data: blob: https:; frame-src https:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

export const PREVIEW_HTML =
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><script src="/microapp-renderer.js"></script>';

/** A classic script and HTML document for the opaque preview iframe. Serving
 * them separately keeps the workspace CSP free of inline-script or blob: script
 * grants and loads without CORS headers under sandbox="allow-scripts". */
export function microappPreviewRuntime(): Plugin {
  const compile = async () => (await transform(await readFile(join(MICROAPP_TEMPLATE_DIR, 'src/preview-frame.ts'), 'utf8'), { loader: 'ts', format: 'iife', target: 'es2022', minify: true })).code;
  return {
    name: 'microapp-preview-runtime',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split('?')[0];
        if (path === '/assets/microapp-preview.html') {
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.setHeader('Cache-Control', 'no-store');
          response.setHeader('X-Frame-Options', 'SAMEORIGIN');
          response.setHeader('Content-Security-Policy', PREVIEW_CSP);
          response.end(PREVIEW_HTML);
          return;
        }
        if (path !== '/microapp-renderer.js') return next();
        void compile().then(code => { response.setHeader('Content-Type', 'application/javascript'); response.setHeader('Cache-Control', 'no-store'); response.end(code); }).catch(next);
      });
    },
    async generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'microapp-renderer.js', source: await compile() });
      this.emitFile({ type: 'asset', fileName: 'assets/microapp-preview.html', source: PREVIEW_HTML });
    },
  };
}
