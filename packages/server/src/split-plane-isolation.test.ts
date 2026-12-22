import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { generateEd25519KeyPair } from '@briand/shared/capability-contract';
import { sha256BodyHex, signSplitPlaneAssertion, type GatewayToMachineClaims } from '@briand/shared/split-plane-auth';
import { CloudCoordinator } from './cloud-coordinator.js';
import { FleetLedger } from './fleet-ledger.js';
import { CloudflareContainerProvisioner } from './cf-container-provisioner.js';
import { LocalWorkerMachineProvisioner } from './local-worker-provisioner.js';
import { legacyProposal, seedLegacyWorker } from './test-support/legacy-workers.js';

function listAllFilesRecursive(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listAllFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

describe('Split-plane per-user machine isolation, zero-key Gateway and suspend/wake', () => {
  it('keeps the Gateway ledger key-free and machine secrets sealed at rest', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'enbox-split-zero-key-'));
    const fleetLedger = new FleetLedger({ path: ':memory:' });
    const coordinator = new CloudCoordinator({
      fleetLedger,
      lotsRootDir: rootDir,
      idleTimeoutMs: 60_000,
    });

    try {
      const ownerDid = 'did:dht:alice-zero-key-owner';
      const machine = await coordinator.wakeMachine(ownerDid);
      assert.ok(machine.enclavePublicKeyJwk?.x);

      // The Gateway ledger holds no private key material, and refuses to store any.
      const gatewayDump = fleetLedger.dumpAllSerializedContent();
      assert.equal(gatewayDump.includes('privateKeys'), false);
      assert.equal(gatewayDump.includes('PrivateKeyJwk'), false);
      const leakedKey = (await generateEd25519KeyPair()).publicKeyJwk;
      assert.throws(
        () => fleetLedger.saveNodeSnapshot(ownerDid, 1, { leakedKey: { ...leakedKey, d: 'private-scalar' } }),
        /Security violation.*forbidden in Gateway FleetLedger/,
      );

      // The machine keeps its keys sealed, with owner-only file permissions.
      const localProv = coordinator.provisioner as LocalWorkerMachineProvisioner;
      const dataDir = localProv.getMachineDataDir(machine.machineId);
      assert.ok(dataDir);
      assert.equal(
        listAllFilesRecursive(rootDir).some(f => f.endsWith('identity.json')),
        false,
      );

      const sealedEnclaveFile = join(dataDir, 'enclave-keys.sealed.json');
      assert.equal(statSync(sealedEnclaveFile).mode & 0o777, 0o600);
      assert.equal(statSync(join(dataDir, 'worker-state.sqlite')).mode & 0o777, 0o600);
      const rawEnclaveEnvelope = readFileSync(sealedEnclaveFile, 'utf8');
      assert.equal(rawEnclaveEnvelope.includes('enclavePrivateKeyJwk'), false);
      assert.equal(rawEnclaveEnvelope.includes('coordinatorPrivateKeyJwk'), false);
    } finally {
      await coordinator.close();
      fleetLedger.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('isolates per-owner Worker Machines and enforces 403 on cross-owner, audience, body-hash, and replay attacks', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'enbox-split-multitenant-'));
    const gatewayKeys = await generateEd25519KeyPair();
    const fleetLedger = new FleetLedger({ path: ':memory:' });
    const coordinator = new CloudCoordinator({
      fleetLedger,
      lotsRootDir: rootDir,
      gatewaySigningKeyPair: {
        privateKey: gatewayKeys.privateKey,
        publicKeyJwk: gatewayKeys.publicKeyJwk,
      },
      idleTimeoutMs: 60_000,
    });

    try {
      const ownerA = 'did:dht:tenant-alpha';
      const ownerB = 'did:dht:tenant-beta';

      const machineA = await coordinator.wakeMachine(ownerA);
      const machineB = await coordinator.wakeMachine(ownerB);

      assert.notEqual(machineA.machineId, machineB.machineId);
      assert.notEqual(machineA.internalUrl, machineB.internalUrl);
      assert.notEqual(machineA.enclavePublicKeyJwk?.x, machineB.enclavePublicKeyJwk?.x);
      assert.notEqual(machineA.coordinatorPublicKeyJwk?.x, machineB.coordinatorPublicKeyJwk?.x);

      const localProv = coordinator.provisioner as LocalWorkerMachineProvisioner;
      assert.notEqual(localProv.getMachineDataDir(machineA.machineId), localProv.getMachineDataDir(machineB.machineId));

      const nowSec = Math.floor(Date.now() / 1000);
      const emptyHash = await sha256BodyHex('');

      // (a) Valid assertion to machineB succeeds (200) and replaying exact same jti fails (403)
      const validClaimsB: GatewayToMachineClaims = {
        purpose: 'enbox-gateway-to-machine-v1',
        iss: 'enbox-gateway',
        aud: machineB.machineId,
        ownerDid: ownerB,
        ownerDidHash: 'hash-b',
        tier: 'starter',
        method: 'GET',
        path: '/internal/worker/healthz',
        bodySha256: emptyHash,
        iat: nowSec,
        exp: nowSec + 60,
        jti: randomUUID(),
      };
      const validTokenB = await signSplitPlaneAssertion(validClaimsB, gatewayKeys.privateKey);
      const okRes = await fetch(`${machineB.internalUrl}/internal/worker/healthz`, {
        headers: { Authorization: `Bearer ${validTokenB}` },
      });
      assert.equal(okRes.status, 200);

      const replayRes = await fetch(`${machineB.internalUrl}/internal/worker/healthz`, {
        headers: { Authorization: `Bearer ${validTokenB}` },
      });
      assert.equal(replayRes.status, 403, 'Replayed GatewayToMachineClaims jti must be rejected with 403');

      // (b) Cross-tenant assertion signed by Gateway for ownerA sent to ownerB's machine -> 403
      const crossOwnerToken = await signSplitPlaneAssertion(
        {
          ...validClaimsB,
          ownerDid: ownerA,
          jti: randomUUID(),
        },
        gatewayKeys.privateKey,
      );
      const crossOwnerRes = await fetch(`${machineB.internalUrl}/internal/worker/healthz`, {
        headers: { Authorization: `Bearer ${crossOwnerToken}` },
      });
      assert.equal(crossOwnerRes.status, 403, 'OwnerB machine must reject assertion carrying ownerDid=ownerA');

      // (c) Wrong audience (aud=machineA.machineId) sent to machineB -> 403
      const wrongAudToken = await signSplitPlaneAssertion(
        {
          ...validClaimsB,
          aud: machineA.machineId,
          jti: randomUUID(),
        },
        gatewayKeys.privateKey,
      );
      const wrongAudRes = await fetch(`${machineB.internalUrl}/internal/worker/healthz`, {
        headers: { Authorization: `Bearer ${wrongAudToken}` },
      });
      assert.equal(wrongAudRes.status, 403, 'Machine must reject assertion targeted at another machineId');

      // (d) Tampered POST body (bodySha256 mismatch) -> 403
      const signedBodyHash = await sha256BodyHex(JSON.stringify({ slotIndex: 1 }));
      const postToken = await signSplitPlaneAssertion(
        {
          ...validClaimsB,
          method: 'POST',
          path: '/internal/worker/prepare-suspend',
          bodySha256: signedBodyHash,
          jti: randomUUID(),
        },
        gatewayKeys.privateKey,
      );
      const tamperedPostRes = await fetch(`${machineB.internalUrl}/internal/worker/prepare-suspend`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${postToken}`,
        },
        body: JSON.stringify({ slotIndex: 2, tampered: true }),
      });
      assert.equal(tamperedPostRes.status, 403, 'Tampered HTTP body must fail bodySha256 check with 403');
    } finally {
      await coordinator.close();
      fleetLedger.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('stops the machine server on suspend, serves mirror reads while suspended, and cold-boots with its state on wake', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'enbox-split-suspend-wake-'));
    const fleetLedger = new FleetLedger({ path: ':memory:' });
    const coordinator = new CloudCoordinator({
      fleetLedger,
      lotsRootDir: rootDir,
      idleTimeoutMs: 60_000,
    });

    try {
      const ownerDid = 'did:dht:bob-suspend-wake';
      const workerDid = 'did:dht:worker-coldboot';
      const machine = await coordinator.wakeMachine(ownerDid);
      const localProv = coordinator.provisioner as LocalWorkerMachineProvisioner;
      seedLegacyWorker(coordinator, fleetLedger, {
        accountId: ownerDid,
        slotIndex: 1,
        workerDid,
        name: 'Worker ColdBoot',
        role: 'Ops Engineer',
        machineDataDir: localProv.getMachineDataDir(machine.machineId),
        proposals: [
          legacyProposal({
            proposalId: 'prop-cold',
            workerDid,
            slotIndex: 1,
            title: 'Runbook',
            summary: 'Rotate logs weekly.',
          }),
        ],
      });

      const serverBeforeSuspend = localProv.getActiveMachineServer(machine.machineId);
      assert.ok(serverBeforeSuspend);
      assert.equal(serverBeforeSuspend.isListening(), true);
      const urlBeforeSuspend = serverBeforeSuspend.getBaseUrl()!;

      const suspended = await coordinator.suspendMachine(ownerDid);
      assert.equal(suspended?.state, 'suspended');
      assert.equal(serverBeforeSuspend.isListening(), false);
      assert.equal(localProv.getActiveMachineServer(machine.machineId), undefined);
      await assert.rejects(() => fetch(`${urlBeforeSuspend}/internal/worker/healthz`));

      // The Gateway mirror answers reads without waking the machine.
      const overviewWhileSuspended = await coordinator.getFleetOverview(ownerDid);
      assert.equal(overviewWhileSuspended.machine.state, 'suspended');
      assert.equal(overviewWhileSuspended.workers[0].pendingProposals, 1);
      assert.equal(coordinator.getWorkerNodeState(ownerDid, 1).proposals.length, 1);
      assert.equal(
        localProv.getActiveMachineServer(machine.machineId),
        undefined,
        'mirror reads must not wake the machine',
      );

      // A verdict wakes the machine, which cold-boots from /data with the proposal intact.
      const accepted = await coordinator.verifyAndRecordProposalVerdict({
        accountId: ownerDid,
        slotIndex: 1,
        proposalId: 'prop-cold',
        verdict: 'accepted',
      });
      assert.equal(accepted.status, 'accepted');
      assert.ok(localProv.getActiveMachineServer(machine.machineId)?.isListening());
    } finally {
      await coordinator.close();
      fleetLedger.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('reuses Cloudflare worker containers and snapshots idempotently, preserves identity without knownMachineId, and never injects Gateway secrets', async () => {
    const previousEnv = {
      OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
      ENBOX_OAUTH_MASTER_KEY: process.env.ENBOX_OAUTH_MASTER_KEY,
    };
    process.env.OPENROUTER_API_KEY = 'sk-or-super-secret-gateway-only';
    process.env.ENBOX_OAUTH_MASTER_KEY = '0123456789abcdef0123456789abcdef';

    const containersByHash = new Map<
      string,
      {
        machineId: string;
        volumeId: string;
        ownerDid: string;
        ownerDidHash: string;
        tier: string;
        gatewayPublicKeyJwk?: unknown;
        lastEnsureBody: Record<string, unknown>;
      }
    >();
    let ensureCreates = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;

      if (url.pathname === '/machines/ensure' && method === 'POST' && body) {
        const ownerDid = String(body.ownerDid ?? '');
        const ownerDidHash = String(body.ownerDidHash ?? createHash('sha256').update(ownerDid).digest('hex'));
        let record = containersByHash.get(ownerDidHash);
        if (!record) {
          ensureCreates += 1;
          record = {
            machineId: `cf-wkr-${ownerDidHash.slice(0, 16)}`,
            volumeId: `cf-r2-${ownerDidHash.slice(0, 16)}`,
            ownerDid,
            ownerDidHash,
            tier: String(body.tier ?? 'starter'),
            gatewayPublicKeyJwk: body.gatewayPublicKeyJwk,
            lastEnsureBody: structuredClone(body),
          };
          containersByHash.set(ownerDidHash, record);
        } else {
          record.tier = String(body.tier ?? record.tier);
          if (body.gatewayPublicKeyJwk) record.gatewayPublicKeyJwk = body.gatewayPublicKeyJwk;
          record.lastEnsureBody = structuredClone(body);
        }
        return Response.json({
          machineId: record.machineId,
          volumeId: record.volumeId,
          region: 'cloudflare',
          state: 'suspended',
          vcpus: record.tier === 'pro' ? 4 : 2,
          memoryMb: record.tier === 'pro' ? 4096 : 2048,
          volumeGb: record.tier === 'pro' ? 30 : 2,
          internalUrl: `http://workers.briand.internal/proxy/${ownerDidHash}`,
        });
      }
      return new Response(JSON.stringify({ error: `Unhandled ${method} ${url.pathname}` }), { status: 500 });
    };

    try {
      const gatewayKeys = await generateEd25519KeyPair();
      const provisioner = new CloudflareContainerProvisioner({
        controlUrl: 'http://workers.briand.internal',
        fetch: mockFetch,
      });

      const ownerDid = 'did:dht:dana-idempotent-owner';
      const ownerDidHash = createHash('sha256').update(ownerDid).digest('hex');

      // 1. Initial provision creates exactly 1 container record with zero Gateway secrets
      const first = await provisioner.ensureMachine({
        ownerDid,
        tier: 'starter',
        gatewayPublicKeyJwk: gatewayKeys.publicKeyJwk,
      });
      assert.equal(ensureCreates, 1);

      const stored = containersByHash.get(ownerDidHash)!;
      assert.equal(stored.lastEnsureBody.ownerDid, ownerDid);
      assert.equal(stored.lastEnsureBody.ownerDidHash, ownerDidHash);
      const serialized = JSON.stringify(stored.lastEnsureBody);
      assert.equal(serialized.includes('sk-or-super-secret-gateway-only'), false);
      assert.equal(serialized.includes('0123456789abcdef0123456789abcdef'), false);

      // 2. Repeated ensureMachine WITH knownMachineId reuses existing container & snapshot
      const second = await provisioner.ensureMachine({
        ownerDid,
        tier: 'starter',
        knownMachineId: first.machineId,
        knownVolumeId: first.volumeId,
        gatewayPublicKeyJwk: gatewayKeys.publicKeyJwk,
      });
      assert.equal(second.machineId, first.machineId);
      assert.equal(second.volumeId, first.volumeId);
      assert.equal(ensureCreates, 1);

      // 3. Repeated ensureMachine WITHOUT knownMachineId discovers container by ownerDidHash
      const third = await provisioner.ensureMachine({
        ownerDid,
        tier: 'starter',
        gatewayPublicKeyJwk: gatewayKeys.publicKeyJwk,
      });
      assert.equal(third.machineId, first.machineId);
      assert.equal(ensureCreates, 1);
    } finally {
      for (const [k, v] of Object.entries(previousEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
