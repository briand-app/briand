import { dirname } from 'node:path';
import { config } from './config.js';
import { restoreEncryptedStateDir } from './cf-state-sync.js';
import { startGateway } from './gateway-main.js';
import { startWorkerMachineFromEnv } from './worker-machine-main.js';
import { startBuilderServer } from './builder-machine-main.js';

async function main() {
  if (config.runtimeRole === 'app-builder') {
    const server = await startBuilderServer();
    console.log(JSON.stringify({ event: 'builder_machine_listening', address: server.address() }));
    let stoppingBuilder = false;
    const shutdownBuilder = () => {
      if (stoppingBuilder) return;
      stoppingBuilder = true;
      server.close(() => process.exit(0));
    };
    process.once('SIGINT', shutdownBuilder);
    process.once('SIGTERM', shutdownBuilder);
    return;
  }

  if (config.runtimeRole === 'worker-machine') {
    const { server, baseUrl, runtime, flushState } = await startWorkerMachineFromEnv();
    console.log(
      JSON.stringify({
        event: 'worker_machine_listening',
        machineId: runtime.machineId,
        ownerDid: runtime.ownerDid,
        baseUrl,
      }),
    );
    let stoppingWorker = false;
    const shutdownWorker = async () => {
      if (stoppingWorker) return;
      stoppingWorker = true;
      const deadline = setTimeout(() => process.exit(1), 35_000);
      deadline.unref();
      try {
        await server.close();
        await flushState();
        clearTimeout(deadline);
        process.exit(0);
      } catch {
        process.exit(1);
      }
    };
    process.once('SIGINT', () => void shutdownWorker());
    process.once('SIGTERM', () => void shutdownWorker());
    return;
  }

  let initialStateEtag: string | undefined;
  if (config.stateSyncUrl && config.oauthMasterKey && config.fleetDbPath !== ':memory:') {
    const restored = await restoreEncryptedStateDir({
      dir: dirname(config.fleetDbPath),
      url: config.stateSyncUrl,
      secretKey: config.oauthMasterKey,
      context: 'briand-gateway-state-v1',
    });
    initialStateEtag = restored.etag;
  }

  const gateway = await startGateway(config, initialStateEtag ? { initialStateEtag } : {});
  console.log(`Briand Gateway is listening at ${gateway.baseUrl}`);
  console.log(`Inference: ${config.apiKey ? config.model : 'not configured; set OPEN_ROUTER'}`);
  if (gateway.reconciledAccounts.length > 0) {
    console.log(
      JSON.stringify({ event: 'machines_reconciled', runningMachines: gateway.reconciledAccounts.length }),
    );
  }

  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    const isCfRuntime = Boolean(config.cfWorkersControlUrl || config.stateSyncUrl);
    const deadline = setTimeout(() => process.exit(1), isCfRuntime ? 55_000 : 225_000);
    deadline.unref();
    try {
      await gateway.close();
      clearTimeout(deadline);
      process.exit(0);
    } catch {
      console.error('The Gateway could not finish a clean shutdown.');
      process.exit(1);
    }
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch(error => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
