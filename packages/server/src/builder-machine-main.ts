import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAX_APP_BUILD_BYTES, type AppBuildPackage } from '@briand/shared/app-artifacts';
import { executeCodeLocally, type CodeSandboxInput } from './code-sandbox.js';
import { readRawBody, sendJsonResponse } from './internal-http.js';
import { MicroAppArtifactStore, MicroAppBuildError } from './microapp-artifacts.js';
import { WorkerSandboxManager, WorkerSandboxSecurityError } from './worker-sandbox.js';

const MAX_CODE_SANDBOX_REQ_BYTES = 12 * 1024 * 1024;

/**
 * Air-gapped Micro-App Build Machine entrypoint (`ENBOX_RUNTIME_ROLE=app-builder`).
 * Runs inside an isolated Cloudflare Container with `enableInternet = false`,
 * zero secrets, zero DWN keys, and a persistent builder workspace reusing template hashes.
 */
export async function startBuilderServer(env: NodeJS.ProcessEnv = process.env, options?: { rootDir?: string }) {
  const host = (env.ENBOX_BUILDER_HOST ?? env.HOST ?? '0.0.0.0').trim();
  const port = Number(env.ENBOX_BUILDER_PORT ?? env.PORT ?? 8090);

  const ownsRootDir = !options?.rootDir;
  const rootDir = options?.rootDir ?? (await mkdtemp(join(tmpdir(), 'briand-builder-')));
  const sandbox = new WorkerSandboxManager({
    lotsBaseDir: join(rootDir, 'lots'),
    useBwrap: false,
  });
  const store = new MicroAppArtifactStore({
    rootDir: join(rootDir, 'apps'),
    sandbox,
    capturePreviews: env.ENBOX_CAPTURE_PREVIEWS !== 'false',
    ephemeralArtifacts: true,
  });

  const server = createServer(async (req, res) => {
    const reqPath = (req.url ?? '/').split('?')[0];
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'GET' && reqPath === '/healthz') {
      sendJsonResponse(res, 200, { ok: true, role: 'app-builder' });
      return;
    }
    if (method === 'POST' && reqPath === '/run-code') {
      try {
        const raw = await readRawBody(req, MAX_CODE_SANDBOX_REQ_BYTES);
        const input = JSON.parse(new TextDecoder().decode(raw)) as CodeSandboxInput;
        const output = await executeCodeLocally(input, { useBwrap: false });
        sendJsonResponse(res, 200, { ok: true, output });
      } catch (error) {
        if (error instanceof WorkerSandboxSecurityError) {
          sendJsonResponse(res, error.status, { ok: false, error: error.message, code: error.code });
          return;
        }
        sendJsonResponse(res, 400, {
          ok: false,
          error: error instanceof Error ? error.message : 'Code execution failed.',
          code: 'CODE_SANDBOX_FAILED',
        });
      }
      return;
    }
    if (method !== 'POST' || reqPath !== '/build') {
      sendJsonResponse(res, 404, { ok: false, error: 'Not found.' });
      return;
    }

    try {
      const raw = await readRawBody(req, MAX_APP_BUILD_BYTES);
      const pkg = JSON.parse(new TextDecoder().decode(raw)) as AppBuildPackage;
      const artifact = await store.build(pkg);
      sendJsonResponse(res, 200, { ok: true, artifact });
    } catch (error) {
      if (error instanceof MicroAppBuildError) {
        sendJsonResponse(res, error.status, {
          ok: false,
          error: error.message,
          code: error.code,
          ...(error.verification ? { verification: error.verification } : {}),
        });
        return;
      }
      if (error instanceof WorkerSandboxSecurityError) {
        sendJsonResponse(res, error.status, { ok: false, error: error.message, code: error.code });
        return;
      }
      const isSyntax = error instanceof SyntaxError;
      sendJsonResponse(res, isSyntax ? 400 : 503, {
        ok: false,
        error: error instanceof Error ? error.message : 'App build failed.',
        code: isSyntax ? 'INVALID_APP_PACKAGE' : 'APP_BUILDER_UNAVAILABLE',
      });
    }
  });

  server.once('close', () => {
    if (ownsRootDir) void rm(rootDir, { recursive: true, force: true }).catch(() => {});
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  return server;
}

const isMainModule = typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  startBuilderServer()
    .then(server => {
      const addr = server.address();
      console.log(JSON.stringify({ event: 'builder_machine_listening', address: addr }));
      const stop = () => {
        server.close(() => process.exit(0));
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    })
    .catch(err => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
