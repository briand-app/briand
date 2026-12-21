import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, it } from 'node:test';
import express, { type Request, type Response, type NextFunction } from 'express';
import { syntheticAccountGrant, syntheticAccountProof } from '@briand/shared/synthetic-account';
import type { ConnectorRegistrationEntry } from '@briand/shared/worker-fleet-protocol';
import { CloudCoordinator } from './cloud-coordinator.js';
import { CloudflareContainerProvisioner } from './cf-container-provisioner.js';
import { FleetLedger } from './fleet-ledger.js';
import { createFleetRouter } from './fleet-routes.js';
import { InferenceAuth } from './inference-auth.js';
import { LocalWorkerMachineProvisioner } from './local-worker-provisioner.js';
import { legacyProposal, seedLegacyWorker } from './test-support/legacy-workers.js';

function createTestFleetApp(auth: InferenceAuth, coordinator: CloudCoordinator) {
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
  app.use('/api/fleet', createFleetRouter({ auth, coordinator }));
  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = Number(error.status) || 500;
    res.status(status >= 400 && status <= 599 ? status : 500).json({
      error: error instanceof Error ? error.message : 'Request failed.',
    });
  });
  return app;
}

describe('Cloud Coordinator, Cloudflare container provisioner and /api/fleet routes', () => {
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
          enclavePublicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'pubX', y: 'pubY' },
          coordinatorPublicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'coordPub' },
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
    assert.equal(woke.coordinatorPublicKeyJwk?.x, 'coordPub');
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
  function quietMachine(owner: string, options: { suspend?: () => Promise<void> } = {}) {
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
      ensureMachine: async () => machine,
      getMachineStatus: async () => machine,
      wakeMachine: async () => {
        events.push('wake');
        return {
          machineId: machine.machineId,
          state: 'awake' as const,
          wokeAt: new Date().toISOString(),
          internalUrl: machine.internalUrl,
          wakeLatencyMs: 1,
        };
      },
      suspendMachine: async () => {
        events.push('suspend-start');
        await options.suspend?.();
        events.push('suspend-end');
        return { machineId: machine.machineId, state: 'suspended' as const, suspendedAt: new Date().toISOString() };
      },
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

  it('requires a management session, answers retired routes with 410, and reviews legacy worker proposals on both planes', async () => {
    const auth = new InferenceAuth({ audience: 'http://localhost:5173', managementVerifier: async () => true });
    const fleetLedger = new FleetLedger({ path: ':memory:' });
    const connectors: ConnectorRegistrationEntry[] = [];
    const coordinator = new CloudCoordinator({
      fleetLedger,
      idleTimeoutMs: 60_000,
      connectorDelegate: {
        listConnectors: () => connectors,
        revokeConnector: (_owner, clientId) => {
          const entry = connectors.find(c => c.clientId === clientId);
          if (!entry) throw new Error(`Connector "${clientId}" is not registered.`);
          entry.revokedAt = new Date().toISOString();
          return entry;
        },
      },
    });
    const app = createTestFleetApp(auth, coordinator);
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
      assert.equal((await request('/api/fleet/status')).status, 401);

      const association = await syntheticAccountGrant(did, { management: true });
      const challenge = await (await request('/api/auth/challenge', {})).json();
      const proof = await syntheticAccountProof(challenge, did, association, async data =>
        sign(null, data, keys.privateKey),
      );
      assert.equal((await request('/api/auth/session', proof)).status, 200);

      const statusJson = await (await request('/api/fleet/status')).json();
      assert.equal(statusJson.cost.tier, 'starter');
      assert.equal(statusJson.machine.vcpus, 2);
      assert.equal(statusJson.machine.memoryMb, 2048);

      // Worker creation, runs, workflows, capabilities and tiers answer 410 instead of 404.
      for (const path of ['/workers', '/workers/1/run', '/workflows', '/capabilities', '/tier', '/connectors']) {
        assert.equal((await request(`/api/fleet${path}`, {})).status, 410, path);
      }

      // A legacy worker with a pending proposal, present on the Gateway mirror and the machine.
      const accountId = association.ownerDid;
      const machine = await coordinator.wakeMachine(accountId);
      const provisioner = coordinator.provisioner as LocalWorkerMachineProvisioner;
      seedLegacyWorker(coordinator, fleetLedger, {
        accountId,
        slotIndex: 1,
        workerDid: 'did:dht:worker-gamma-01',
        name: 'Worker Gamma',
        role: 'Code Auditor Worker',
        machineDataDir: provisioner.getMachineDataDir(machine.machineId),
        proposals: [
          legacyProposal({
            proposalId: 'prop-audit',
            workerDid: 'did:dht:worker-gamma-01',
            slotIndex: 1,
            title: 'Dependency audit',
            summary: 'No vulnerable dependencies were found.',
          }),
        ],
      });

      const pending = await (await request('/api/fleet/proposals')).json();
      assert.deepEqual(
        pending.proposals.map((p: { id: string }) => p.id),
        ['prop-audit'],
      );

      const verdictRes = await request('/api/fleet/proposals/prop-audit/verdict', {
        slotIndex: 1,
        verdict: 'accepted',
        committedRecordId: 'dwn-user-record-999',
      });
      assert.equal(verdictRes.status, 200);
      const verdictJson = await verdictRes.json();
      assert.equal(verdictJson.proposal.status, 'accepted');
      assert.equal(verdictJson.proposal.committedRecordId, 'dwn-user-record-999');
      assert.equal(coordinator.getWorkerNodeState(accountId, 1).proposals[0].status, 'accepted');
      assert.deepEqual((await (await request('/api/fleet/proposals')).json()).proposals, []);

      // Connectors are listed and revoked through the OAuth issuer's delegate.
      connectors.push({ clientId: 'claude-code', entryId: 'entry-1' } as ConnectorRegistrationEntry);
      assert.equal((await (await request('/api/fleet/connectors')).json()).connectors.length, 1);
      const revoked = await (await request('/api/fleet/connectors/claude-code/revoke', {})).json();
      assert.ok(revoked.connector.revokedAt);
      assert.equal((await request('/api/fleet/connectors/unknown/revoke', {})).status, 404);
    } finally {
      await coordinator.close();
      fleetLedger.close();
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    }
  });
});
