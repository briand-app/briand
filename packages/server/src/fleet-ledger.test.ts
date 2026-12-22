import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DidDht } from '@enbox/dids';
import { verifyWorkloadGrantProof } from './account-proof.js';
import { FleetLedger, FleetQuotaError } from './fleet-ledger.js';
import { WORKER_FLEET_PROTOCOL_URI } from '@briand/shared/worker-fleet-protocol';
import { syntheticAccountGrant } from '@briand/shared/synthetic-account';

describe('U2: Workload Account Proofs and Fleet Quota & Machine Ledger', () => {
  it('verifies owner-signed workload grants to Worker DIDs on worker-fleet/v1', async () => {
    const owner = await DidDht.create({ options: { publish: false } });
    const worker = await DidDht.create({ options: { publish: false } });
    const expiresAt = Date.now() + 60_000;
    const { grant } = await syntheticAccountGrant(worker.uri, {
      owner,
      expiresAt,
      protocol: WORKER_FLEET_PROTOCOL_URI,
    });

    const verified = await verifyWorkloadGrantProof(grant, owner.uri, worker.uri);
    assert.equal(verified.ownerDid, owner.uri);
    assert.equal(verified.granteeDid, worker.uri);
    assert.equal(verified.protocol, WORKER_FLEET_PROTOCOL_URI);
    assert.equal(verified.expiresAt, expiresAt);
  });

  it('tracks machine state and compute time without ever blocking work on usage', () => {
    let clock = Date.parse('2026-11-06T00:00:00.000Z');
    const ledger = new FleetLedger({ path: ':memory:', now: () => clock });
    const accountId = 'did:dht:owner-fleet-1';

    const machine = ledger.ensureMachine(accountId);
    assert.equal(machine.tier, 'starter');
    assert.equal(machine.status, 'suspended');
    assert.match(machine.coordinatorDid, /^did:dht:coordinator-/);

    // Any number of legacy workers may run at once; there is no concurrency allowance.
    for (let slot = 1; slot <= 6; slot++) {
      ledger.registerWorker(accountId, {
        slotIndex: slot,
        workerDid: `did:dht:worker-${slot}`,
        name: `Worker #${slot}`,
        role: 'Data Processor',
      });
      ledger.setWorkerStatus(accountId, slot, 'running');
    }
    assert.equal(ledger.getMachine(accountId)?.status, 'running');

    // Lot numbers stay bounded by the machine size.
    assert.throws(
      () =>
        ledger.registerWorker(accountId, {
          slotIndex: 21,
          workerDid: 'did:dht:worker-21',
          name: 'Worker #21',
          role: 'Extra',
        }),
      (err: unknown) => err instanceof FleetQuotaError && err.code === 'MAX_LOTS_EXCEEDED',
    );

    // Compute time is still recorded...
    clock += 30 * 60 * 1000;
    const suspended = ledger.markMachineSuspended(accountId);
    assert.equal(suspended.activeComputeSeconds, 1800);
    assert.equal(suspended.activeHours, 0.5);

    // ...but even far past any former allowance, waking is never refused.
    ledger.markMachineAwake(accountId);
    clock += 2000 * 3600 * 1000;
    ledger.markMachineSuspended(accountId);
    assert.ok(ledger.getMachine(accountId)!.activeHours > 2000);
    assert.doesNotThrow(() => ledger.markMachineAwake(accountId));
    ledger.close();
  });
});
