import { pathToFileURL } from 'node:url';
import { restoreEncryptedStateDir, StateSyncScheduler, StateSyncSupersededError } from './cf-state-sync.js';
import { WorkerMachineRuntime } from './worker-machine-runtime.js';
import { WorkerMachineServer } from './worker-machine-server.js';

function parseGatewayPublicKeyJwk(raw: string | undefined): { kty: 'OKP'; crv: 'Ed25519'; x: string } {
  if (!raw || !raw.trim()) {
    throw new Error('ENBOX_GATEWAY_PUBLIC_KEY_JWK is required for worker-machine runtime.');
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (parsed?.kty !== 'OKP' || parsed?.crv !== 'Ed25519' || typeof parsed?.x !== 'string' || !parsed.x) {
    throw new Error('ENBOX_GATEWAY_PUBLIC_KEY_JWK must be a valid Ed25519 OKP JWK.');
  }
  return { kty: 'OKP', crv: 'Ed25519', x: parsed.x };
}

/** Fails fast on configuration that is unsafe in production. */
export function assertProductionWorkerConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return;
  if (!(env.BRIAND_REMOTE_BUILDER_URL ?? '').trim()) {
    throw new Error(
      'Production requires BRIAND_REMOTE_BUILDER_URL for isolated micro-app builds. Local builds are supported only in local development.',
    );
  }
}

export async function startWorkerMachineFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<{
  runtime: WorkerMachineRuntime;
  server: WorkerMachineServer;
  baseUrl: string;
  flushState: () => Promise<void>;
  stopStateSync: () => void;
}> {
  const ownerDid = (env.ENBOX_OWNER_DID ?? '').trim();
  if (!ownerDid.startsWith('did:')) {
    throw new Error('ENBOX_OWNER_DID must be set to a valid owner DID URI for worker-machine runtime.');
  }
  const machineId = (env.ENBOX_MACHINE_ID ?? 'worker-machine-local').trim();
  const dataDir = (env.ENBOX_WORKER_DATA_DIR ?? '/data').trim();
  const gatewayPublicKeyJwk = parseGatewayPublicKeyJwk(env.ENBOX_GATEWAY_PUBLIC_KEY_JWK);
  // Bind dual-stack wildcard inside container networking by default.
  const host = (env.ENBOX_WORKER_HOST ?? env.HOST ?? '::').trim();
  const port = Number(env.ENBOX_WORKER_PORT ?? env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Invalid ENBOX_WORKER_PORT.');
  }
  assertProductionWorkerConfig(env);

  const stateSyncUrl = (env.BRIAND_STATE_URL ?? '').trim();
  const stateSecret = (env.ENBOX_MACHINE_VOLUME_SECRET ?? '').trim();
  let stateSync: StateSyncScheduler | undefined;
  if (stateSyncUrl) {
    if (stateSecret.length < 16) {
      throw new Error('ENBOX_MACHINE_VOLUME_SECRET is required when BRIAND_STATE_URL is configured.');
    }
    const syncOptions = {
      dir: dataDir,
      url: stateSyncUrl,
      secretKey: stateSecret,
      context: `briand-worker-state-v1:${ownerDid}`,
    };
    const restored = await restoreEncryptedStateDir(syncOptions);
    stateSync = new StateSyncScheduler({
      ...syncOptions,
      initialEtag: restored.etag,
      pollIntervalMs: 15_000,
      onError: err =>
        console.warn(
          JSON.stringify({ event: 'worker_state_sync_failed', error: err instanceof Error ? err.message : 'unknown' }),
        ),
    });
  }

  const remoteBuilderUrl = (env.BRIAND_REMOTE_BUILDER_URL ?? '').trim() || undefined;
  const runtime = new WorkerMachineRuntime({
    machineId,
    ownerDid,
    dataDir,
    remoteBuilderUrl,
    onPrepareSuspend: async () => {
      if (stateSync) {
        try {
          await stateSync.flushNow({ skipIfUnchanged: true });
        } catch (err) {
          if (!(err instanceof StateSyncSupersededError)) throw err;
        }
      }
    },
  });
  await runtime.getPublicKeys();
  stateSync?.start();

  const server = new WorkerMachineServer({
    machineId,
    ownerDid,
    gatewayPublicKeyJwk,
    runtime,
    host,
    port,
  });
  const baseUrl = await server.start();
  const stopStateSync = () => {
    stateSync?.stop();
  };
  const flushState = async () => {
    if (!stateSync) return;
    stateSync.stop();
    try {
      await stateSync.flushNow({ skipIfUnchanged: true });
    } catch (err) {
      if (!(err instanceof StateSyncSupersededError)) throw err;
    }
  };
  return { runtime, server, baseUrl, flushState, stopStateSync };
}

const isMainModule = typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  startWorkerMachineFromEnv()
    .then(({ server, baseUrl, runtime, flushState, stopStateSync }) => {
      process.stdout.write(
        JSON.stringify({
          event: 'worker_machine_listening',
          machineId: runtime.machineId,
          ownerDid: runtime.ownerDid,
          baseUrl,
        }) + '\n',
      );
      let stopping = false;
      const shutdown = async () => {
        if (stopping) return;
        stopping = true;
        const deadline = setTimeout(() => process.exit(1), 35_000);
        deadline.unref();
        try {
          stopStateSync();
          await server.close();
          await flushState();
          clearTimeout(deadline);
          process.exit(0);
        } catch {
          clearTimeout(deadline);
          process.exit(1);
        }
      };
      process.once('SIGINT', () => void shutdown());
      process.once('SIGTERM', () => void shutdown());
    })
    .catch(err => {
      process.stderr.write(`Worker machine startup failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
