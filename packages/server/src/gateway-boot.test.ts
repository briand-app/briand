import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { generateEd25519KeyPair } from '@briand/shared/capability-contract';
import { loadGatewayConfig } from './gateway-config.js';
import {
  startGateway,
  assertProductionGatewayConfig,
  resolveGatewayShutdownTimeouts,
  type StartedGateway,
} from './gateway-main.js';
import { assertProductionWorkerConfig, startWorkerMachineFromEnv } from './worker-machine-main.js';

const CF_WORKERS_URL = 'http://workers.briand.internal';
const OWNER = 'did:example:gateway-boot-owner';
const MASTER_KEY = 'boot-test-master-key-0123456789abcdef-0123456789';

interface FakeContainer {
  id: string;
  volumeId: string;
  region: string;
  ownerDid: string;
  ownerDidHash: string;
  state: 'started' | 'suspended';
  gatewayPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  worker?: Awaited<ReturnType<typeof startWorkerMachineFromEnv>>;
}

/**
 * Minimal in-memory Cloudflare Worker control plane. Waking a container boots a real
 * WorkerMachineServer with the container's pinned Gateway key, so Gateway↔worker
 * authentication is exercised end to end, including across Gateway restarts.
 */
class FakeCfWorkersControl {
  readonly containers = new Map<string, FakeContainer>();
  readonly configUpdates: Array<{ machineId: string; gatewayPublicKeyJwk: unknown }> = [];

  constructor(private readonly rootDir: string) {}

  private findById(machineId: string): FakeContainer | undefined {
    for (const container of this.containers.values()) {
      if (container.id === machineId) return container;
    }
    return undefined;
  }

  private async bootWorker(container: FakeContainer): Promise<void> {
    if (container.worker) return;
    container.worker = await startWorkerMachineFromEnv({
      ENBOX_OWNER_DID: container.ownerDid,
      ENBOX_MACHINE_ID: container.id,
      ENBOX_GATEWAY_PUBLIC_KEY_JWK: JSON.stringify(container.gatewayPublicKeyJwk),
      ENBOX_WORKER_DATA_DIR: join(this.rootDir, `worker-${container.id}`),
      ENBOX_WORKER_HOST: '127.0.0.1',
      ENBOX_WORKER_PORT: '0',
    });
  }

  private async stopWorker(container: FakeContainer): Promise<void> {
    const worker = container.worker;
    container.worker = undefined;
    if (worker) await worker.server.close();
  }

  async closeAll(): Promise<void> {
    for (const container of this.containers.values()) {
      await this.stopWorker(container);
    }
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const urlStr = input instanceof Request ? input.url : String(input);
    const parsed = new URL(urlStr);
    if (parsed.origin !== CF_WORKERS_URL) {
      return fetch(input, init);
    }

    const path = parsed.pathname;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (path.startsWith('/proxy/')) {
      const proxyMatch = path.match(/^\/proxy\/([^/]+)(\/.*)$/);
      const container = proxyMatch ? this.containers.get(proxyMatch[1]) : undefined;
      if (!container?.worker) {
        throw new TypeError(`fetch failed: container ${proxyMatch?.[1] ?? 'unknown'} is not running`);
      }
      return fetch(`${container.worker.baseUrl}${proxyMatch![2]}${parsed.search}`, init);
    }

    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, any>) : {};

    if (path === '/machines/ensure' && method === 'POST') {
      const ownerDid = String(body.ownerDid ?? '');
      const ownerDidHash = String(body.ownerDidHash ?? createHash('sha256').update(ownerDid).digest('hex'));
      let container = this.containers.get(ownerDidHash);
      if (!container) {
        container = {
          id: `cf-wkr-${ownerDidHash.slice(0, 16)}`,
          volumeId: `cf-r2-${ownerDidHash.slice(0, 16)}`,
          region: 'cloudflare',
          ownerDid,
          ownerDidHash,
          state: 'suspended',
          gatewayPublicKeyJwk: body.gatewayPublicKeyJwk,
        };
        this.containers.set(ownerDidHash, container);
      } else {
        if (
          body.gatewayPublicKeyJwk &&
          JSON.stringify(body.gatewayPublicKeyJwk) !== JSON.stringify(container.gatewayPublicKeyJwk)
        ) {
          this.configUpdates.push({ machineId: container.id, gatewayPublicKeyJwk: body.gatewayPublicKeyJwk });
          container.gatewayPublicKeyJwk = body.gatewayPublicKeyJwk;
          await this.stopWorker(container);
          container.state = 'suspended';
        }
      }
      return Response.json({
        machineId: container.id,
        volumeId: container.volumeId,
        region: container.region,
        state: container.state === 'started' ? 'awake' : 'suspended',
        vcpus: 2,
        memoryMb: 2048,
        volumeGb: 2,
        internalUrl: `${CF_WORKERS_URL}/proxy/${container.ownerDidHash}`,
      });
    }

    if (path === '/volumes' && method === 'GET') return Response.json({ volumes: [] });
    if (path === '/machines' && method === 'GET') {
      return Response.json({
        machines: [...this.containers.values()].map(c => this.view(c)),
      });
    }

    const match = path.match(/^\/machines\/([^/]+)(?:\/([a-z]+))?$/);
    const container = match ? this.findById(decodeURIComponent(match[1])) : undefined;
    if (!match || !container) return Response.json({ error: 'not found' }, { status: 404 });
    const action = match[2];

    if (!action && method === 'GET') {
      return Response.json({
        machineId: container.id,
        volumeId: container.volumeId,
        region: container.region,
        state: container.state === 'started' ? 'awake' : 'suspended',
        vcpus: 2,
        memoryMb: 2048,
        volumeGb: 2,
        internalUrl: `${CF_WORKERS_URL}/proxy/${container.ownerDidHash}`,
      });
    }
    if (action === 'wake' && method === 'POST') {
      if (
        body.gatewayPublicKeyJwk &&
        JSON.stringify(body.gatewayPublicKeyJwk) !== JSON.stringify(container.gatewayPublicKeyJwk)
      ) {
        this.configUpdates.push({ machineId: container.id, gatewayPublicKeyJwk: body.gatewayPublicKeyJwk });
        container.gatewayPublicKeyJwk = body.gatewayPublicKeyJwk;
        await this.stopWorker(container);
      }
      await this.bootWorker(container);
      container.state = 'started';
      return Response.json({
        machineId: container.id,
        ownerDidHash: container.ownerDidHash,
        internalUrl: `${CF_WORKERS_URL}/proxy/${container.ownerDidHash}`,
      });
    }
    if (action === 'suspend' && method === 'POST') {
      await this.stopWorker(container);
      container.state = 'suspended';
      return Response.json({ ok: true });
    }
    return Response.json({ error: `unsupported ${method} ${path}` }, { status: 400 });
  };

  private view(container: FakeContainer) {
    return {
      id: container.id,
      state: container.state,
      region: container.region,
      volumeId: container.volumeId,
      ownerDidHash: container.ownerDidHash,
    };
  }
}

function gatewayEnv(dir: string, overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '0',
    ENBOX_INTERNAL_BROKER_PORT: '0',
    APP_ORIGIN: 'http://localhost:5173',
    ENBOX_USAGE_DB: join(dir, 'usage.sqlite'),
    ENBOX_FLEET_DB: join(dir, 'fleet.sqlite'),
    ENBOX_OAUTH_DB: join(dir, 'oauth.sqlite'),
    ENBOX_OAUTH_MASTER_KEY: MASTER_KEY,
    BRIAND_CF_WORKERS_URL: CF_WORKERS_URL,
    ...overrides,
  };
}

async function reserveFreePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  return port;
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition.');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

describe('Production Gateway boot path (index.ts wiring)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'enbox-gateway-boot-'));
  const cfControl = new FakeCfWorkersControl(dir);
  const running: StartedGateway[] = [];

  async function boot(env: NodeJS.ProcessEnv): Promise<StartedGateway> {
    const gateway = await startGateway(loadGatewayConfig(env), { fetch: cfControl.fetch }, env);
    running.push(gateway);
    return gateway;
  }

  async function stop(gateway: StartedGateway): Promise<void> {
    await gateway.close();
    running.splice(running.indexOf(gateway), 1);
  }

  after(async () => {
    for (const gateway of [...running]) await gateway.close();
    await cfControl.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses production local fallbacks and requires worker, code sandbox, and remote builder URLs', async () => {
    const prodEnv = (overrides: NodeJS.ProcessEnv = {}) =>
      gatewayEnv(dir, {
        NODE_ENV: 'production',
        APP_ORIGIN: 'https://briand.app',
        BRIAND_CF_WORKERS_URL: CF_WORKERS_URL,
        BRIAND_CODE_SANDBOX_URL: 'http://builder.briand.internal/run-code',
        ...overrides,
      });

    for (const badWorkersUrl of ['', '   ']) {
      const env = prodEnv({ BRIAND_CF_WORKERS_URL: badWorkersUrl });
      assert.throws(() => assertProductionGatewayConfig(loadGatewayConfig(env), env), /requires BRIAND_CF_WORKERS_URL/);
    }
    for (const badSandboxUrl of [undefined, '', '   ']) {
      const env = prodEnv({ BRIAND_CODE_SANDBOX_URL: badSandboxUrl });
      assert.throws(
        () => assertProductionGatewayConfig(loadGatewayConfig(env), env),
        /requires BRIAND_CODE_SANDBOX_URL/,
      );
    }

    const validGatewayEnv = prodEnv({
      ENBOX_USAGE_DB: join(dir, 'prod-usage.sqlite'),
      ENBOX_FLEET_DB: join(dir, 'prod-fleet.sqlite'),
      ENBOX_OAUTH_DB: join(dir, 'prod-oauth.sqlite'),
      ENBOX_INTERNAL_BROKER_PORT: String(await reserveFreePort()),
    });
    assert.doesNotThrow(() => assertProductionGatewayConfig(loadGatewayConfig(validGatewayEnv), validGatewayEnv));
    const gateway = await boot(validGatewayEnv);
    await stop(gateway);

    const gwJwk = JSON.stringify((await generateEd25519KeyPair()).publicKeyJwk);
    const workerEnv = (overrides: NodeJS.ProcessEnv = {}) => ({
      ENBOX_OWNER_DID: OWNER,
      ENBOX_MACHINE_ID: 'cf-wkr-prod-check',
      ENBOX_GATEWAY_PUBLIC_KEY_JWK: gwJwk,
      ENBOX_WORKER_DATA_DIR: join(dir, 'worker-prod-check'),
      ENBOX_WORKER_HOST: '127.0.0.1',
      ENBOX_WORKER_PORT: '0',
      ...overrides,
    });

    for (const badBuilderUrl of [undefined, '', '   ']) {
      const env = workerEnv({ NODE_ENV: 'production', BRIAND_REMOTE_BUILDER_URL: badBuilderUrl });
      assert.throws(() => assertProductionWorkerConfig(env), /requires BRIAND_REMOTE_BUILDER_URL/);
      await assert.rejects(() => startWorkerMachineFromEnv(env), /requires BRIAND_REMOTE_BUILDER_URL/);
    }

    const prodWorker = await startWorkerMachineFromEnv(
      workerEnv({ NODE_ENV: 'production', BRIAND_REMOTE_BUILDER_URL: 'http://builder.briand.internal/build' }),
    );
    await prodWorker.server.close();

    const devWorker = await startWorkerMachineFromEnv(workerEnv({ NODE_ENV: 'development' }));
    await devWorker.server.close();
  });

  it('keeps worker containers reachable across a Gateway restart and reconciles running containers', async () => {
    const env = gatewayEnv(dir, {
      ENBOX_INTERNAL_BROKER_PORT: String(await reserveFreePort()),
      ENBOX_ALLOWED_DWN_ENDPOINTS: 'https://obsolete-provider-list.test',
    });
    const first = await boot(env);
    const firstKey = JSON.parse(first.fleetLedger.getGatewaySigningKey()!.publicKeyJwkJson);

    const woke = await first.coordinator.wakeMachine(OWNER);
    assert.equal(woke.state, 'awake');
    assert.ok(woke.enclavePublicKeyJwk, 'signed health check must succeed against the real worker');
    assert.equal(cfControl.containers.size, 1);
    const container = [...cfControl.containers.values()][0];
    assert.deepEqual(container.gatewayPublicKeyJwk, firstKey);
    const selected = await (container.worker!.runtime as any).sessionPool.selectedDwnEndpoints(OWNER, [
      'https://wallet-selected.provider.test:8443/dwn',
    ]);
    assert.deepEqual(
      selected,
      ['https://wallet-selected.provider.test:8443/dwn'],
      'The standalone worker accepts its wallet session’s provider without operator registration.',
    );

    // Restart the Gateway; the worker container keeps running.
    await stop(first);
    const second = await boot(env);

    assert.deepEqual(second.reconciledAccounts, [OWNER], 'running containers get idle suspension re-armed');
    assert.deepEqual(
      JSON.parse(second.fleetLedger.getGatewaySigningKey()!.publicKeyJwkJson),
      firstKey,
      'Gateway signing key must survive restarts',
    );
    const rewoken = await second.coordinator.wakeMachine(OWNER);
    assert.equal(rewoken.machineId, container.id);
    assert.equal(cfControl.configUpdates.length, 0, 'no container reconfiguration needed when the key is stable');
    await stop(second);
  });

  it('refuses to boot with the wrong master key instead of silently rotating the Gateway key', async () => {
    const env = gatewayEnv(dir, { ENBOX_OAUTH_MASTER_KEY: 'a-different-master-key-0123456789abcdef-012345' });
    await assert.rejects(() => boot(env));
  });

  it('reconfigures an existing container whose pinned Gateway key drifted', async () => {
    // A fresh fleet DB forces a new Gateway key while the existing container still pins the old one.
    const env = gatewayEnv(dir, { ENBOX_FLEET_DB: join(dir, 'fleet-rotated.sqlite') });
    const gateway = await boot(env);
    const newKey = JSON.parse(gateway.fleetLedger.getGatewaySigningKey()!.publicKeyJwkJson);

    const woke = await gateway.coordinator.wakeMachine(OWNER);
    assert.equal(cfControl.containers.size, 1, 'the existing container is reused, not duplicated');
    assert.equal(woke.machineId, [...cfControl.containers.values()][0].id);
    assert.ok(woke.enclavePublicKeyJwk, 'reconfigured container answers signed health check');
    const update = cfControl.configUpdates.at(-1);
    assert.ok(update, 'drifted key must be pushed to the container');
    assert.deepEqual(update.gatewayPublicKeyJwk, newKey);
    await stop(gateway);
  });

  it('runs durable schedules', async () => {
    const path = join(dir, 'fleet-schedules.sqlite');
    const gateway = await boot(gatewayEnv(dir, { ENBOX_FLEET_DB: path }));
    try {
      const schedule = gateway.coordinator.jobs.upsertSchedule({
        ownerDid: OWNER,
        id: 'routine-check',
        kind: 'routine.run',
        title: 'Run routine',
        input: { routineId: 'example' },
        intervalMs: 60000,
        enabled: true,
      });
      const db = new DatabaseSync(`${path}.jobs.sqlite`);
      db.prepare('UPDATE background_schedules SET next_run_at=? WHERE id=?').run(Date.now() - 1000, schedule.id);
      db.close();
      const fired = await waitFor(() => gateway.coordinator.jobs.list(OWNER).find(job => job.kind === 'routine.run'));
      assert.ok(fired, 'the durable runner enqueued the scheduled routine');
      assert.ok(Date.parse(gateway.coordinator.jobs.listSchedules(OWNER)[0].nextRunAt) > Date.now());
    } finally {
      await stop(gateway);
    }
  });

  it('resolves per-workload OpenRouter models with OPENROUTER_MODEL fallback', () => {
    const base = loadGatewayConfig({ OPENROUTER_MODEL: 'base-model' });
    assert.equal(base.model, 'base-model');
    assert.equal(base.safetyFallbackModel, 'base-model');
    assert.deepEqual(base.models, {
      chat: 'base-model',
      catalog: 'base-model',
      appPlanning: 'base-model',
      appCode: 'thinkingmachines/inkling-2-small',
      webSearch: 'base-model',
    });

    const custom = loadGatewayConfig({
      OPENROUTER_MODEL: 'base-model',
      ENBOX_SAFETY_FALLBACK_MODEL: 'fallback-m',
      OPENROUTER_CHAT_MODEL: 'chat-m',
      OPENROUTER_CATALOG_MODEL: 'cat-m',
      OPENROUTER_APP_PLANNING_MODEL: 'plan-m',
      OPENROUTER_APP_CODE_MODEL: 'code-m',
      OPENROUTER_SEARCH_MODEL: 'search-m',
    });
    assert.equal(custom.safetyFallbackModel, 'fallback-m');
    assert.deepEqual(custom.models, {
      chat: 'chat-m',
      catalog: 'cat-m',
      appPlanning: 'plan-m',
      appCode: 'code-m',
      webSearch: 'search-m',
    });
  });

  it('defaults shutdown drain to 8s when state sync is enabled and honors env overrides', () => {
    assert.deepEqual(
      resolveGatewayShutdownTimeouts(
        { cfWorkersControlUrl: 'http://workers.briand.internal', stateSyncUrl: 'http://state.briand.internal' },
        {},
      ),
      { drainTimeoutMs: 8_000, idleTimeoutMs: 5_000 },
    );
    assert.deepEqual(
      resolveGatewayShutdownTimeouts(
        { cfWorkersControlUrl: 'http://workers.briand.internal', stateSyncUrl: 'http://state.briand.internal' },
        { ENBOX_SHUTDOWN_DRAIN_MS: '14000' },
      ),
      { drainTimeoutMs: 14_000, idleTimeoutMs: 5_000 },
    );
    assert.deepEqual(
      resolveGatewayShutdownTimeouts({ cfWorkersControlUrl: 'http://workers.briand.internal', stateSyncUrl: '' }, {}),
      { drainTimeoutMs: 25_000, idleTimeoutMs: 5_000 },
    );
    assert.deepEqual(resolveGatewayShutdownTimeouts({ cfWorkersControlUrl: '', stateSyncUrl: '' }, {}), {
      drainTimeoutMs: 200_000,
      idleTimeoutMs: 10_000,
    });
  });
});
