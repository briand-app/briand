import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, it } from 'node:test';
import express, { type Request, type Response, type NextFunction } from 'express';
import {
  BACKGROUND_DATA_OPERATION_META,
  getBackgroundDataOperationMeta,
  isReadOnlyBackgroundOperation,
  type BackgroundDataOperationName,
} from '@briand/shared/background-data';
import { sealDelegatedSessionForMachine } from '@briand/shared/capability-contract';
import { syntheticAccountGrant, syntheticAccountProof } from '@briand/shared/synthetic-account';
import { createBackgroundRouter } from './background-routes.js';
import { BackgroundWorkspace } from './background-workspace.js';
import { CloudCoordinator } from './cloud-coordinator.js';
import { CloudflareContainerProvisioner } from './cf-container-provisioner.js';
import { FleetLedger } from './fleet-ledger.js';
import { InferenceAuth } from './inference-auth.js';

function createTestBackgroundMachineApp(auth: InferenceAuth, coordinator: CloudCoordinator) {
  const workspace = new BackgroundWorkspace(coordinator);
  const app = express();
  app.use(express.json({ limit: '256kb' }));
  app.post('/api/auth/challenge', (req, res) => res.json(auth.challenge(req, res)));
  app.post('/api/auth/session', async (req, res, next) => {
    try {
      res.json(await auth.establish(req, res, req.body));
    } catch (err) {
      next(err);
    }
  });
  app.use('/api/background', createBackgroundRouter({ auth, workspace }));
  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = Number(error.status) || 500;
    res.status(status >= 400 && status <= 599 ? status : 500).json({
      error: error instanceof Error ? error.message : 'Request failed.',
    });
  });
  return app;
}

describe('Cloud Coordinator, Cloudflare container provisioner and /api/background machine/forget routes', () => {
  it('provisions 2 vCPU / 2048 MB single-tenant Worker Containers with snapshots and no Gateway secrets', async () => {
    const requests: Array<{ url: string; method: string; body?: unknown }> = [];
    const ownerDid = 'did:dht:alice-owner';
    const ownerHash = createHash('sha256').update(ownerDid).digest('hex');
    const machineId = `cf-wkr-${ownerHash.slice(0, 16)}`;
    const volumeId = `cf-r2-${ownerHash.slice(0, 16)}`;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, method, body });
      if (url.endsWith('/machines/ensure') && method === 'POST') {
        return Response.json({
          machineId,
          volumeId,
          region: 'cloudflare',
          state: 'suspended',
          vcpus: 2,
          memoryMb: 2048,
          volumeGb: 2,
          internalUrl: `http://workers.briand.internal/proxy/${ownerHash}`,
        });
      }
      if (url.endsWith(`/machines/${machineId}/wake`) && method === 'POST') {
        return Response.json({
          machineId,
          ownerDidHash: ownerHash,
          internalUrl: `http://workers.briand.internal/proxy/${ownerHash}`,
        });
      }
      if (url.includes('/internal/worker/healthz') && method === 'GET') {
        return Response.json({
          ok: true,
          machineId,
          ownerDid,
          enclavePublicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'pubX', y: 'pubY' },
        });
      }
      if (url.endsWith('/internal/worker/prepare-suspend') && method === 'POST') {
        return Response.json({ ok: true, preparedAt: new Date().toISOString() });
      }
      if (url.endsWith(`/machines/${machineId}/suspend`) && method === 'POST') {
        return Response.json({ ok: true });
      }
      return Response.json({
        machineId,
        volumeId,
        region: 'cloudflare',
        state: 'suspended',
        vcpus: 2,
        memoryMb: 2048,
        volumeGb: 2,
      });
    };

    const provisioner = new CloudflareContainerProvisioner({
      controlUrl: 'http://workers.briand.internal',
      fetch: mockFetch,
    });

    const machine = await provisioner.ensureMachine({
      ownerDid,
      tier: 'starter',
    });
    assert.equal(machine.machineId, machineId);
    assert.equal(machine.volumeId, volumeId);
    assert.equal(machine.vcpus, 2);
    assert.equal(machine.memoryMb, 2048);

    const ensureReq = requests.find(r => r.url.endsWith('/machines/ensure') && r.method === 'POST');
    assert.ok(ensureReq);
    assert.equal((ensureReq.body as any).ownerDid, ownerDid);
    assert.equal((ensureReq.body as any).ownerDidHash, ownerHash);
    assert.equal((ensureReq.body as any).tier, 'starter');
    assert.equal('OPENROUTER_API_KEY' in (ensureReq.body as any), false);
    assert.equal('ENBOX_OAUTH_MASTER_KEY' in (ensureReq.body as any), false);

    const woke = await provisioner.wakeMachine(machine.machineId, { ownerDid });
    assert.equal(woke.state, 'awake');
    assert.equal(woke.enclavePublicKeyJwk?.x, 'pubX');
    const suspended = await provisioner.suspendMachine(machine.machineId, { ownerDid });
    assert.equal(suspended.state, 'suspended');
  });

  it('heals ledger rows for machines destroyed outside the Gateway after a restart, without provisioning', async () => {
    const fleetLedger = new FleetLedger({ path: ':memory:' });
    const owners = ['did:dht:phantom-a', 'did:dht:phantom-b'];
    owners.forEach((owner, index) => {
      fleetLedger.updateMachineMetadata(owner, {
        machineId: `gone-${index}`,
        internalUrl: `http://workers.briand.internal/proxy/gone-${index}`,
      });
      fleetLedger.markMachineAwake(owner);
    });
    const calls: string[] = [];
    const provisioner = new CloudflareContainerProvisioner({
      controlUrl: 'http://workers.briand.internal',
      fetch: async (input, init) => {
        const url = String(input);
        calls.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.includes('/proxy/')) throw new TypeError('fetch failed');
        if (url.endsWith('/suspend')) return new Response('{}', { status: 404 });
        throw new Error(`Unexpected request ${url}`);
      },
    });
    const coordinator = new CloudCoordinator({ fleetLedger, provisioner, idleTimeoutMs: 10 });
    try {
      await coordinator.ready();
      assert.deepEqual(coordinator.reconcileAfterRestart().sort(), [...owners].sort());
      for (let waited = 0; fleetLedger.listRunningMachineAccountIds().length && waited < 3000; waited += 20) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.deepEqual(fleetLedger.listRunningMachineAccountIds(), []);
      for (const owner of owners) assert.equal(fleetLedger.getMachine(owner)?.status, 'suspended');
      assert.ok(
        calls.every(call => !call.includes('/machines/ensure')),
        'healing never provisions',
      );
    } finally {
      await coordinator.close();
      fleetLedger.close();
    }
  });

  it('still idle-suspends a running machine after a wake fails its health check', async () => {
    const fleetLedger = new FleetLedger({ path: ':memory:' });
    const owner = 'did:dht:unhealthy-wake';
    fleetLedger.updateMachineMetadata(owner, {
      machineId: 'm-1',
      internalUrl: 'http://workers.briand.internal/proxy/hash-1',
    });
    fleetLedger.markMachineAwake(owner);
    const suspends: string[] = [];
    const provisioner = new CloudflareContainerProvisioner({
      controlUrl: 'http://workers.briand.internal',
      healthPollIntervalMs: 0,
      healthPollAttempts: 1,
      wakeTimeoutMs: 500,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.includes('/proxy/')) throw new TypeError('fetch failed');
        if (url.endsWith('/machines/ensure')) {
          return Response.json({
            machineId: 'm-1',
            volumeId: 'cf-r2-m1',
            region: 'cloudflare',
            state: 'suspended',
            vcpus: 2,
            memoryMb: 2048,
            volumeGb: 2,
            internalUrl: 'http://workers.briand.internal/proxy/hash-1',
          });
        }
        if (url.endsWith('/machines/m-1/wake')) {
          return Response.json({
            machineId: 'm-1',
            ownerDidHash: 'hash-1',
            internalUrl: 'http://workers.briand.internal/proxy/hash-1',
          });
        }
        if (url.endsWith('/machines/m-1/suspend')) {
          suspends.push(url);
          return Response.json({ ok: true });
        }
        throw new Error(`Unexpected request ${init?.method ?? 'GET'} ${url}`);
      },
    });
    const coordinator = new CloudCoordinator({ fleetLedger, provisioner, idleTimeoutMs: 10 });
    try {
      await coordinator.ready();
      await assert.rejects(() => coordinator.wakeMachine(owner));
      for (let waited = 0; fleetLedger.getMachine(owner)?.status === 'running' && waited < 3000; waited += 20) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(fleetLedger.getMachine(owner)?.status, 'suspended');
      assert.equal(suspends.length, 1);
    } finally {
      await coordinator.close();
      fleetLedger.close();
    }
  });

  // A machine that is being frozen, or has stopped answering, never replies. These cover what the gateway does then.
  function quietMachine(
    owner: string,
    options: { suspend?: () => Promise<void>; wake?: (id: string) => Promise<void> } = {},
  ) {
    const fleetLedger = new FleetLedger({ path: ':memory:' });
    const machine = {
      machineId: 'm-quiet',
      volumeId: 'vol-quiet',
      state: 'awake' as const,
      region: 'cloudflare',
      internalUrl: 'http://workers.briand.internal/proxy/quiet',
      vcpus: 2,
      memoryMb: 2048,
      volumeGb: 2,
    };
    fleetLedger.updateMachineMetadata(owner, {
      machineId: machine.machineId,
      volumeId: machine.volumeId,
      internalUrl: machine.internalUrl,
    });
    fleetLedger.markMachineAwake(owner);
    const events: string[] = [];
    const provisioner = {
      ensureMachine: async (i?: { ownerDid?: string; accountId?: string }) => {
        const row = i ? fleetLedger.getMachine(i.ownerDid ?? i.accountId ?? owner) : undefined;
        const id = row?.machineId ?? machine.machineId;
        return {
          ...machine,
          machineId: id,
          volumeId: row?.volumeId ?? machine.volumeId,
          internalUrl: `http://workers.briand.internal/proxy/${id}`,
        };
      },
      wakeMachine: async (id = machine.machineId) => {
        events.push('wake');
        await options.wake?.(id);
        return {
          machineId: id,
          state: 'awake' as const,
          wokeAt: new Date().toISOString(),
          internalUrl: `http://workers.briand.internal/proxy/${id}`,
          wakeLatencyMs: 1,
        };
      },
      suspendMachine: async (id = machine.machineId) => {
        events.push('suspend-start');
        await options.suspend?.();
        events.push('suspend-end');
        return { machineId: id, state: 'suspended' as const, suspendedAt: new Date().toISOString() };
      },
      destroyMachine: async (id: string) => (
        events.push(`destroy:${id}`), { machineDestroyed: true, volumeDeleted: true }
      ),
      listLiveMachines: async () => [],
    };
    return { fleetLedger, provisioner, events };
  }
  /** Never answers; ends the way a real request does when its deadline passes. */
  const noAnswer = (init?: RequestInit) =>
    new Promise<globalThis.Response>((_resolve, reject) =>
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)),
    );

  it('gives a request to a silent machine a deadline, and asks once more when the request only reads', async () => {
    const owner = 'did:dht:silent-machine';
    const { fleetLedger, provisioner, events } = quietMachine(owner);
    const requests: string[] = [];
    let silent = 1;
    const coordinator = new CloudCoordinator({
      fleetLedger,
      provisioner,
      idleTimeoutMs: 60_000,
      machineRequestTimeouts: { check: 60, data: 60 },
      fetchImpl: async (input, init) => {
        const operation = JSON.parse(String(init?.body ?? '{}')).request?.operation ?? String(input);
        requests.push(operation);
        if (silent-- > 0) return noAnswer(init);
        return Response.json({ ok: true, result: { ready: true, modules: [] } });
      },
    });
    try {
      await coordinator.ready();
      // The first status check is never answered. It is given up on after its deadline and asked again.
      const started = Date.now();
      assert.deepEqual(await coordinator.executeBackgroundData(owner, { operation: 'status' }), {
        ready: true,
        modules: [],
      });
      assert.ok(Date.now() - started < 5000, 'a silent machine does not hold a request for minutes');
      assert.deepEqual(requests, ['status', 'status']);
      assert.deepEqual(events, ['wake', 'wake'], 'the machine is checked again before the second attempt');

      // A write is not repeated here: its job retries it with its own receipt. The caller is told plainly.
      silent = 1;
      requests.length = 0;
      await assert.rejects(
        coordinator.executeBackgroundData(owner, {
          operation: 'commit',
          module: 'https://enbox.id/modules/tasks/v1',
          path: 'task',
          operationId: 'op-1',
          data: { title: 'x' },
        }),
        (error: Error & { code?: string; status?: number }) =>
          error.code === 'WORKER_TIMEOUT' && error.status === 504 && /did not answer in time/.test(error.message),
      );
      assert.deepEqual(requests, ['commit']);

      // A read that goes unanswered twice fails with the same plain message, not the HTTP client's.
      silent = 2;
      requests.length = 0;
      await assert.rejects(
        coordinator.executeBackgroundData(owner, {
          operation: 'query',
          module: 'https://enbox.id/modules/tasks/v1',
          path: 'task',
        }),
        /did not answer in time/,
      );
      assert.deepEqual(requests, ['query', 'query']);

      // The caller giving up is not a timeout, and is not retried.
      silent = 1;
      requests.length = 0;
      const abort = new AbortController();
      const pending = coordinator.executeBackgroundData(owner, { operation: 'status' }, { signal: abort.signal });
      await new Promise(resolve => setTimeout(resolve, 10));
      abort.abort(new Error('caller left'));
      await assert.rejects(pending, /caller left/);
      assert.deepEqual(requests, ['status']);
    } finally {
      await coordinator.close();
      fleetLedger.close();
    }
  });

  it('checks a machine once for a burst of work, and again as soon as it stops answering', async () => {
    const owner = 'did:dht:burst';
    const { fleetLedger, provisioner, events } = quietMachine(owner);
    let failing = false;
    const coordinator = new CloudCoordinator({
      fleetLedger,
      provisioner,
      idleTimeoutMs: 60_000,
      fetchImpl: async input => {
        if (String(input).endsWith('/background/data')) events.push('request');
        if (failing) throw new TypeError('fetch failed');
        return Response.json({ ok: true, result: { ready: true, modules: [] } });
      },
    });
    try {
      await coordinator.ready();
      // Saving a dozen records is a dozen reads and writes in a row.
      await Promise.all(
        Array.from({ length: 4 }, () => coordinator.executeBackgroundData(owner, { operation: 'status' })),
      );
      for (let index = 0; index < 8; index++) await coordinator.executeBackgroundData(owner, { operation: 'status' });
      assert.equal(
        events.filter(event => event === 'wake').length,
        1,
        'the provisioner is asked about the machine once, not before each of the twelve',
      );
      assert.equal(events.filter(event => event === 'request').length, 12);

      // A machine that stops answering is no longer taken on trust: the next request checks it properly.
      failing = true;
      events.length = 0;
      await assert.rejects(
        coordinator.executeBackgroundData(owner, {
          operation: 'commit',
          module: 'https://enbox.id/modules/tasks/v1',
          path: 'task',
          operationId: 'op-2',
          data: { title: 'x' },
        }),
        (error: Error & { code?: string; status?: number }) =>
          error.code === 'WORKER_UNREACHABLE' && error.status === 503 && /could not be reached/.test(error.message),
      );
      assert.deepEqual(events, ['request'], 'the write went to the machine it trusted');
      failing = false;
      events.length = 0;
      await coordinator.executeBackgroundData(owner, { operation: 'status' });
      assert.deepEqual(events, ['wake', 'request']);
    } finally {
      await coordinator.close();
      fleetLedger.close();
    }
  });

  it('says where a slow operation spent its time, without saying whose it was', async () => {
    const owner = 'did:dht:slow-operation';
    const { fleetLedger, provisioner } = quietMachine(owner);
    const coordinator = new CloudCoordinator({
      fleetLedger,
      provisioner,
      idleTimeoutMs: 60_000,
      slowOperationMs: 0,
      fetchImpl: async () => {
        await new Promise(resolve => setTimeout(resolve, 35));
        return Response.json({ ok: true, result: { records: [] }, timing: { workerMs: 12, sessionMs: 9 } });
      },
    });
    const logged: Array<Record<string, unknown>> = [];
    const warn = console.warn;
    console.warn = (line: unknown) => {
      try {
        logged.push(JSON.parse(String(line)));
      } catch {
        /* Not one of ours. */
      }
    };
    try {
      await coordinator.ready();
      await coordinator.executeBackgroundData(owner, {
        operation: 'query',
        module: 'https://enbox.id/modules/tasks/v1',
        path: 'task',
      });
    } finally {
      console.warn = warn;
      await coordinator.close();
      fleetLedger.close();
    }
    const operation = logged.find(entry => entry.event === 'slow_worker_operation')!;
    assert.deepEqual(
      {
        operation: operation.operation,
        module: operation.module,
        path: operation.path,
        workerMs: operation.workerMs,
        sessionMs: operation.sessionMs,
        attempt: operation.attempt,
      },
      {
        operation: 'query',
        module: 'https://enbox.id/modules/tasks/v1',
        path: 'task',
        workerMs: 12,
        sessionMs: 9,
        attempt: 1,
      },
    );
    assert.ok(
      Number(operation.requestMs) >= 15 &&
        Number(operation.ms) >= Number(operation.requestMs) &&
        Number(operation.machineMs) >= 0 &&
        Number(operation.machineMs) + Number(operation.requestMs) === Number(operation.ms),
      `unexpected timing breakdown: ${JSON.stringify(operation)}`,
    );
    const wake = logged.find(entry => entry.event === 'slow_machine_wake')!;
    assert.deepEqual(Object.keys(wake).sort(), ['event', 'lookupMs', 'ms', 'startMs', 'suspendWaitMs', 'syncMs']);
    assert.ok(!JSON.stringify(logged).includes(owner), 'timings name no account');
  });

  it('a wake that fails still leaves the machine owed a suspension, because the runtime may have started it anyway', async () => {
    const owner = 'did:dht:failed-wake';
    const { fleetLedger, provisioner, events } = quietMachine(owner);
    fleetLedger.markMachineSuspended(owner);
    // The gateway gave up on a slow start; the container finished waking moments later and ran unrecorded.
    provisioner.wakeMachine = async () => {
      events.push('wake');
      throw new Error('The background worker is still starting. Retry shortly.');
    };
    const coordinator = new CloudCoordinator({
      fleetLedger,
      provisioner,
      idleTimeoutMs: 10,
      fetchImpl: async () => {
        throw new Error('No request is sent to a machine that did not wake.');
      },
    });
    try {
      await coordinator.ready();
      await assert.rejects(coordinator.executeBackgroundData(owner, { operation: 'status' }), /still starting/);
      assert.equal(fleetLedger.getMachine(owner)?.status, 'running', 'recorded as running, so it is not forgotten');
      for (let waited = 0; fleetLedger.getMachine(owner)?.status === 'running' && waited < 3000; waited += 5)
        await new Promise(resolve => setTimeout(resolve, 5));
      assert.deepEqual(events, ['wake', 'suspend-start', 'suspend-end']);
      assert.equal(fleetLedger.getMachine(owner)?.status, 'suspended');
    } finally {
      await coordinator.close();
      fleetLedger.close();
    }
  });

  it('never sends work to a machine that is being suspended: the work waits, then wakes it', async () => {
    const owner = 'did:dht:suspend-race';
    let finishSuspend!: () => void;
    const suspended = new Promise<void>(resolve => {
      finishSuspend = resolve;
    });
    const { fleetLedger, provisioner, events } = quietMachine(owner, { suspend: () => suspended });
    const coordinator = new CloudCoordinator({
      fleetLedger,
      provisioner,
      idleTimeoutMs: 10,
      fetchImpl: async () => {
        events.push('request');
        return Response.json({ ok: true, result: { ready: true, modules: [] } });
      },
    });
    try {
      await coordinator.ready();
      coordinator.reconcileAfterRestart();
      // The machine idles out and its suspension begins.
      for (let waited = 0; !events.includes('suspend-start') && waited < 3000; waited += 5)
        await new Promise(resolve => setTimeout(resolve, 5));
      assert.deepEqual(events, ['suspend-start']);
      // Work arrives while the suspension is still under way.
      const work = coordinator.executeBackgroundData(owner, { operation: 'status' });
      await new Promise(resolve => setTimeout(resolve, 40));
      assert.deepEqual(
        events,
        ['suspend-start'],
        'nothing is sent, and no wake is attempted, until the suspension has finished',
      );
      finishSuspend();
      assert.deepEqual(await work, { ready: true, modules: [] });
      assert.deepEqual(events, ['suspend-start', 'suspend-end', 'wake', 'request']);
      assert.equal(fleetLedger.getMachine(owner)?.status, 'running');

      // The idle timer firing while work is in flight leaves the machine alone.
      events.length = 0;
      let release!: () => void;
      const held = new Promise<void>(resolve => {
        release = resolve;
      });
      const coordinatorFetch = coordinator as unknown as { fetchImpl: typeof fetch };
      coordinatorFetch.fetchImpl = async () => {
        events.push('request');
        await held;
        return Response.json({ ok: true, result: { ready: true, modules: [] } });
      };
      const long = coordinator.executeBackgroundData(owner, { operation: 'status' });
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.ok(!events.includes('suspend-start'), 'a machine with work in flight is not idled out');
      release();
      await long;
    } finally {
      finishSuspend();
      await coordinator.close();
      fleetLedger.close();
    }
  });

  it('requires a management session and serves /api/background/machine/{status,wake} and /api/background/forget', async () => {
    const auth = new InferenceAuth({ audience: 'http://localhost:5173', managementVerifier: async () => true });
    const fleetLedger = new FleetLedger({ path: ':memory:' });
    const coordinator = new CloudCoordinator({
      fleetLedger,
      idleTimeoutMs: 60_000,
    });
    const app = createTestBackgroundMachineApp(auth, coordinator);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    let cookie = '';
    const keys = generateKeyPairSync('ed25519');
    const publicJwk = keys.publicKey.export({ format: 'jwk' });
    const did = 'did:jwk:' + Buffer.from(JSON.stringify(publicJwk)).toString('base64url');

    const request = async (path: string, body?: unknown) => {
      const response = await fetch(url + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json',
          ...(cookie ? { cookie } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const set = response.headers.getSetCookie()[0];
      if (set) cookie = set.split(';')[0];
      return response;
    };

    try {
      assert.equal((await request('/api/background/machine/status')).status, 401);

      const association = await syntheticAccountGrant(did, { management: true });
      const challenge = await (await request('/api/auth/challenge', {})).json();
      const proof = await syntheticAccountProof(challenge, did, association, async data =>
        sign(null, data, keys.privateKey),
      );
      assert.equal((await request('/api/auth/session', proof)).status, 200);

      const statusRes = await request('/api/background/machine/status');
      assert.equal(statusRes.status, 200);
      const statusJson = await statusRes.json();
      assert.equal(statusJson.machine.vcpus, 2);
      assert.equal(statusJson.machine.memoryMb, 2048);
      assert.equal(statusJson.machine.state, 'suspended');
      assert.equal(statusJson.machine.status, 'suspended');
      assert.ok(statusJson.machine.enclavePublicKeyJwk?.x);
      assert.equal(statusJson.machine.internalUrl, undefined);

      const wakeRes = await request('/api/background/machine/wake', {});
      assert.equal(wakeRes.status, 200);
      const wakeJson = await wakeRes.json();
      assert.equal(wakeJson.machine.state, 'awake');
      assert.equal(wakeJson.machine.status, 'running');
      assert.equal(wakeJson.machine.machineId, statusJson.machine.machineId);

      const job = coordinator.jobs.enqueue({
        ownerDid: association.ownerDid,
        kind: 'capture.records',
        title: 'Capture memory',
        input: { sourceId: 'mem-forget-1', text: 'Temporary fact' },
        idempotencyKey: 'forget-route-1',
      });
      const forgetRes = await request('/api/background/forget', {
        recordIds: ['mem-forget-1'],
      });
      assert.equal(forgetRes.status, 200);
      const forgetJson = await forgetRes.json();
      assert.equal(forgetJson.ok, true);
      assert.equal(forgetJson.forgottenCount, 1);
      assert.deepEqual(forgetJson.forgottenJobIds, [job.id]);
      assert.equal(coordinator.jobs.get(association.ownerDid, job.id).stage, 'forgotten');
    } finally {
      await coordinator.close();
      fleetLedger.close();
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    }
  });

  it('preserves pending eviction before subsequent store on wake, skips direct RPCs while suspending, holds whileActive on delegated reads, and chains backgroundSyncs purges', async () => {
    const owner = 'did:dht:evict-and-sync-order';
    let releaseSuspend!: () => void;
    let suspendGate: Promise<void> | undefined;
    const { fleetLedger, provisioner, events } = quietMachine(owner, {
      suspend: async () => {
        if (suspendGate) await suspendGate;
      },
    });
    fleetLedger.markMachineSuspended(owner);

    const rpcLog: Array<{ method: string; path: string; body: any }> = [];
    let releasePurge1!: () => void;
    let purge1Gate: Promise<void> | undefined;
    let releaseRead!: () => void;
    let readGate: Promise<void> | undefined;

    const coordinator = new CloudCoordinator({
      fleetLedger,
      provisioner,
      idleTimeoutMs: 15,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        rpcLog.push({ method, path: url.pathname, body });
        if (url.pathname.endsWith('/internal/worker/purge') && purge1Gate) {
          const gate = purge1Gate;
          purge1Gate = undefined;
          await gate;
        }
        if (url.pathname.endsWith('/internal/worker/dwn/delegated-read') && readGate) {
          const gate = readGate;
          readGate = undefined;
          await gate;
          return Response.json({ ok: true, result: { memories: [], memoriesComplete: true } });
        }
        return Response.json({ ok: true, result: { ready: true, modules: [] } });
      },
    });

    const fakeEnvelope = (gen: number) => ({
      version: 1 as const,
      ownerDid: owner,
      machineId: 'm-quiet',
      contextId: 'background',
      grantGeneration: gen,
      epk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
      iv: '00'.repeat(12),
      ciphertext: 'aa',
      sealedAt: new Date().toISOString(),
    });

    try {
      await coordinator.ready();

      // 1. Machine suspended: evict then store must NOT overwrite the evict op; wake must run DELETE strictly before POST.
      await coordinator.evictMachineDelegatedSession(owner, 'background');
      await coordinator.storeMachineDelegatedSession({
        ownerDid: owner,
        contextId: 'background',
        grantGeneration: 2,
        allowedProtocols: ['https://briand.app/modules/assistant/v1'],
        envelope: fakeEnvelope(2),
      });
      const queuedBeforeWake = fleetLedger.listMachineOps(owner, 'delegated-session');
      assert.equal(queuedBeforeWake.length, 2, 'store must not overwrite pending evict op');

      await coordinator.wakeMachine(owner);
      const sessionRpcs = rpcLog.filter(r => r.path.endsWith('/internal/worker/dwn/delegated-session'));
      assert.deepEqual(
        sessionRpcs.map(r => r.method),
        ['DELETE', 'POST'],
        'pending eviction must run strictly before store on wake',
      );
      assert.equal(fleetLedger.countMachineOps(owner, 'delegated-session'), 0);

      // 2. While suspending: store, evict, and purge skip direct RPCs and enqueue durably for next wake.
      rpcLog.length = 0;
      suspendGate = new Promise<void>(resolve => {
        releaseSuspend = resolve;
      });
      const suspendingPromise = coordinator.suspendMachine(owner);
      for (let waited = 0; !events.includes('suspend-start') && waited < 2000; waited += 5) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      await coordinator.evictMachineDelegatedSession(owner, 'background');
      await coordinator.storeMachineDelegatedSession({
        ownerDid: owner,
        contextId: 'background',
        grantGeneration: 3,
        allowedProtocols: ['https://briand.app/modules/assistant/v1'],
        envelope: fakeEnvelope(3),
      });
      coordinator.purgeOwner(owner, { recordIds: ['rec-while-suspending'] });
      assert.equal(rpcLog.length, 0, 'no direct RPCs may be sent while suspending');
      assert.equal(fleetLedger.countMachineOps(owner, 'delegated-session'), 2);
      assert.equal(fleetLedger.countMachineOps(owner, 'purge'), 1);

      releaseSuspend();
      suspendGate = undefined;
      await suspendingPromise;

      // Next wake delivers DELETE, POST (gen 3), and purge in order.
      await coordinator.wakeMachine(owner);
      assert.deepEqual(
        rpcLog.map(r => `${r.method} ${r.path.split('/').slice(-2).join('/')}`),
        ['DELETE dwn/delegated-session', 'POST dwn/delegated-session', 'POST worker/purge'],
      );

      // 3. Back-to-back purgeOwner calls chain on backgroundSyncs so suspendMachine waits for BOTH.
      rpcLog.length = 0;
      purge1Gate = new Promise<void>(resolve => {
        releasePurge1 = resolve;
      });
      coordinator.purgeOwner(owner, { recordIds: ['rec-chain-1'] });
      coordinator.purgeOwner(owner, { recordIds: ['rec-chain-2'] });
      events.length = 0;
      const suspendAfterPurges = coordinator.suspendMachine(owner);
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(events.includes('suspend-start'), false, 'suspend must wait for chained backgroundSyncs purges');
      releasePurge1();
      await suspendAfterPurges;
      const purgeBodies = rpcLog.filter(r => r.path.endsWith('/internal/worker/purge')).map(r => r.body.recordIds[0]);
      assert.deepEqual(purgeBodies, ['rec-chain-1', 'rec-chain-2'], 'both chained purges complete before suspend');

      // 4. executeDelegatedRead holds whileActive so idle timer does not suspend mid-read.
      events.length = 0;
      readGate = new Promise<void>(resolve => {
        releaseRead = resolve;
      });
      const readPromise = coordinator.executeDelegatedRead({
        ownerDid: owner,
        entry: {
          entryId: 'conn-1',
          ownerDid: owner,
          spiffeId: 'spiffe://briand/conn-1',
          clientId: 'client-1',
          displayName: 'Test connector',
          allowedProtocols: [],
          allowedMemoryScopes: [],
          grantGeneration: 1,
          defaultTtlSeconds: 300,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        unsealed: {
          ownerDid: owner,
          entryId: 'conn-1',
          clientId: 'client-1',
          grantGeneration: 1,
          allowedProtocols: [],
          allowedMemoryScopes: [],
          enclaveDelegatedEnvelope: { ...fakeEnvelope(1), contextId: 'conn-1' },
          sealedAt: new Date().toISOString(),
        },
        request: { operation: 'listMemories' },
      });
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.equal(events.includes('suspend-start'), false, 'delegated read must keep machine active via whileActive');
      releaseRead();
      const readResult = await readPromise;
      assert.deepEqual(readResult, { memories: [], memoriesComplete: true });
    } finally {
      releaseSuspend?.();
      releasePurge1?.();
      releaseRead?.();
      await coordinator.close();
      fleetLedger.close();
    }
  });

  it('handles non-JSON 502/503 responses and awaits wakeInFlight on adminDestroy/adminDestroyAll', async () => {
    const defer = () => {
      let resolve!: () => void;
      return { p: new Promise<void>(r => (resolve = r)), resolve };
    };
    const [ownerA, ownerB] = ['did:dht:p2-coord-a', 'did:dht:p2-coord-b'];
    const gates: Record<string, { in: ReturnType<typeof defer>; out: ReturnType<typeof defer> }> = {};
    const doneWake: string[] = [];
    const { fleetLedger, provisioner, events } = quietMachine(ownerA, {
      wake: async id => {
        if (!gates[id]) return;
        gates[id].in.resolve();
        await gates[id].out.p;
        doneWake.push(id);
      },
    });
    fleetLedger.updateMachineMetadata(ownerB, { machineId: 'm-b', volumeId: 'v-b' });
    let calls = 0;
    const okRec = () => Response.json({ ok: true, result: { record: { id: 'r-1' } } });
    let reply = () => (++calls === 1 ? new Response('<html>502</html>', { status: 502 }) : okRec());
    const opts = { fleetLedger, provisioner, idleTimeoutMs: 60_000, fetchImpl: async () => reply() };
    const coord = new CloudCoordinator(opts);
    try {
      await coord.ready();
      const mod = 'https://enbox.id/modules/tasks/v1';
      const r = await coord.executeBackgroundData(ownerA, { operation: 'read-record', module: mod, recordId: 'r-1' });
      assert.deepEqual([calls, (r.record as any)?.id], [2, 'r-1']);
      calls = 0;
      reply = () => (++calls, new Response('Service Unavailable', { status: 503 }));
      const wOp = {
        operation: 'commit' as const,
        module: mod,
        path: 'task',
        operationId: 'op503',
        data: { title: 'x' },
      };
      const is503 = (e: any) => !(e instanceof SyntaxError) && e.code === 'WORKER_UNREACHABLE' && e.status === 503;
      await assert.rejects(coord.executeBackgroundData(ownerA, wOp), is503);
      assert.equal(calls, 1);
      const targets = [
        [ownerA, 'm-quiet', () => coord.adminDestroyMachine('m-quiet')],
        [ownerB, 'm-b', () => coord.adminDestroyAllMachines()],
      ] as const;
      for (const [owner, id, destroy] of targets) {
        gates[id] = { in: defer(), out: defer() };
        const wake = coord.wakeMachine(owner);
        await gates[id].in.p;
        const done = destroy();
        await new Promise(r => setTimeout(r, 25));
        assert.equal(events.includes(`destroy:${id}`), false);
        gates[id].out.resolve();
        await Promise.all([wake, done]);
        assert.ok(doneWake.includes(id) && events.includes(`destroy:${id}`));
      }
      assert.equal(fleetLedger.listAllMachines().length, 0);
    } finally {
      for (const g of Object.values(gates)) g.out.resolve();
      await coord.close();
      fleetLedger.close();
    }
  });

  it('retries wake after a failed wake and drops terminal 409 pending machine ops on next wake', async () => {
    const owner = 'did:dht:coord-retry-409';
    const fleetLedger = new FleetLedger({ path: ':memory:' });
    fleetLedger.ensureMachine(owner, { machineId: 'm-1', volumeId: 'v-1', region: 'iad', tier: 'starter' });
    let failWake = true;
    let wakeAttempts = 0;
    const provisioner = {
      ensureMachine: async () => ({
        machineId: 'm-1',
        volumeId: 'v-1',
        region: 'iad',
        state: 'suspended' as const,
        vcpus: 1,
        memoryMb: 256,
        volumeGb: 1,
      }),
      wakeMachine: async () => {
        wakeAttempts++;
        if (failWake) throw new Error('Fly API timeout');
        return {
          machineId: 'm-1',
          state: 'awake' as const,
          wokeAt: new Date().toISOString(),
          wakeLatencyMs: 5,
          internalUrl: 'http://127.0.0.1:9999',
        };
      },
      suspendMachine: async () => ({
        machineId: 'm-1',
        state: 'suspended' as const,
        suspendedAt: new Date().toISOString(),
      }),
    };

    let calls = 0;
    const coordinator = new CloudCoordinator({
      fleetLedger,
      provisioner,
      fetchImpl: async (_url, init) => {
        calls++;
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { contextId?: string };
        if (parsed.contextId === 'stale-409') {
          return Response.json({ code: 'CONFLICT', error: 'stale context' }, { status: 409 });
        }
        return Response.json({ ok: true });
      },
    });

    try {
      await coordinator.ready();
      await assert.rejects(() => coordinator.wakeMachine(owner), /Fly API timeout/);
      assert.equal(wakeAttempts, 1);

      const keyPair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
        'deriveBits',
        'deriveKey',
      ])) as CryptoKeyPair;
      const pubJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
      for (const [contextId, grantGeneration] of [
        ['stale-409', 1],
        ['healthy-op', 2],
      ] as const) {
        const envelope = await sealDelegatedSessionForMachine({
          ownerDid: owner,
          contextId,
          grantGeneration,
          sessionPayload: { dummy: grantGeneration },
          machinePublicKeyJwk: pubJwk,
        });
        await coordinator.storeMachineDelegatedSession({
          ownerDid: owner,
          contextId,
          grantGeneration,
          allowedProtocols: [],
          envelope,
        });
      }
      assert.equal(fleetLedger.countMachineOps(owner), 2);

      failWake = false;
      const woke = await coordinator.wakeMachine(owner);
      assert.equal(wakeAttempts, 2);
      assert.equal(woke.state, 'awake');
      assert.equal(fleetLedger.countMachineOps(owner), 0);
      assert.equal(calls, 2);
    } finally {
      await coordinator.close();
      fleetLedger.close();
    }
  });

  it('classifies all 14 background data operations in BACKGROUND_DATA_OPERATION_META', () => {
    assert.equal(Object.keys(BACKGROUND_DATA_OPERATION_META).length, 14);
    const groups = [
      ['status check-access', true, 'control', false],
      ['query exists read-record attachment read-file notebook-read', true, 'read', true],
      ['commit write-attachment write-file promote-attachment-to-file notebook-write', false, 'write', false],
      ['delete', false, 'delete', false],
    ] as const;
    for (const [list, readOnly, kind, retryWithBackupSession] of groups) {
      for (const op of list.split(' ') as BackgroundDataOperationName[]) {
        assert.equal(isReadOnlyBackgroundOperation(op), readOnly, op);
        assert.deepEqual(getBackgroundDataOperationMeta(op), { readOnly, kind, retryWithBackupSession });
      }
    }
    assert.equal(isReadOnlyBackgroundOperation({ operation: 'read-record', module: 'm', recordId: 'r' }), true);
  });
});
