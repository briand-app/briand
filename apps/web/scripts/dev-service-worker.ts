import { resolve } from 'node:path';
import { build, type Plugin } from 'vite';

/** Serve the real worker as a bundled ES module in development too. Chromium
 * rejects the SDK's expanded Vite dependency graph as a service-worker script
 * resource graph. No globals/SDK shims or fake worker are used. Dev deliberately
 * leaves app assets uncached so HMR and network test adapters keep working. */
export function devServiceWorker(): Plugin {
  return {
    name: 'enbox-bundled-development-worker',
    apply: 'serve',
    async configureServer(server) {
      const source = resolve(server.config.root, 'src/sw.ts');
      let code = '';
      let pending: Promise<void> | undefined;
      const compile = () =>
        (pending ??= (async () => {
          const result = await build({
            configFile: false,
            root: server.config.root,
            publicDir: false,
            logLevel: 'silent',
            clearScreen: false,
            define: { 'import.meta.env.PROD': 'false', 'import.meta.env.DEV': 'true' },
            build: {
              write: false,
              minify: true,
              sourcemap: false,
              target: 'es2022',
              rolldownOptions: { input: source, output: { format: 'es', codeSplitting: false } },
            },
          });
          const outputs = Array.isArray(result) ? result : [result];
          const entry = outputs
            .flatMap(output => ('output' in output ? output.output : []))
            .find(output => output.type === 'chunk' && output.isEntry);
          if (!entry || entry.type !== 'chunk') throw new Error('Development service worker did not compile.');
          code = entry.code;
        })().finally(() => {
          pending = undefined;
        }));
      await compile();
      server.watcher.on('change', filename => {
        if (resolve(filename) === source) void compile().catch(error => server.config.logger.error(String(error)));
      });
      server.middlewares.use(async (request, response, next) => {
        if (request.url?.split('?')[0] !== '/dev-sw.js') return next();
        try {
          if (pending) await pending;
          response.setHeader('Content-Type', 'application/javascript');
          response.setHeader('Cache-Control', 'no-store');
          response.setHeader('Service-Worker-Allowed', '/');
          response.end(code);
        } catch {
          response.statusCode = 503;
          response.end('Service worker build unavailable');
        }
      });
    },
  };
}
