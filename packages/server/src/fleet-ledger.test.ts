import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DidDht } from '@enbox/dids';
import { ACCOUNT_GRANT_PROTOCOL } from '@briand/shared/auth-contract';
import { syntheticAccountGrant } from '@briand/shared/synthetic-account';
import { verifyWorkloadGrantProof } from './account-proof.js';
import { FleetLedger } from './fleet-ledger.js';

describe('Workload Account Proofs and Machine Ledger', () => {
  it('verifies owner-signed account grants on the active protocol', async () => {
    const owner = await DidDht.create({ options: { publish: false } });
    const delegate = await DidDht.create({ options: { publish: false } });
    const expiresAt = Date.now() + 60_000;
    const { grant } = await syntheticAccountGrant(delegate.uri, {
      owner,
      expiresAt,
      protocol: ACCOUNT_GRANT_PROTOCOL,
    });

    const verified = await verifyWorkloadGrantProof(grant, owner.uri, delegate.uri);
    assert.equal(verified.ownerDid, owner.uri);
    assert.equal(verified.granteeDid, delegate.uri);
    assert.equal(verified.protocol, ACCOUNT_GRANT_PROTOCOL);
    assert.equal(verified.expiresAt, expiresAt);
  });

  it('tracks machine state and compute time without ever blocking work on usage', () => {
    let clock = Date.parse('2026-11-06T00:00:00.000Z');
    const ledger = new FleetLedger({ path: ':memory:', now: () => clock });
    const accountId = 'did:dht:owner-fleet-1';

    const machine = ledger.ensureMachine(accountId);
    assert.equal(machine.tier, 'standard');
    assert.equal(machine.status, 'suspended');
    assert.equal(machine.tierSpec.cpus, 2);
    assert.equal(machine.tierSpec.memoryMb, 2048);
    assert.equal(machine.tierSpec.volumeGb, 2);

    ledger.markMachineAwake(accountId);
    assert.equal(ledger.getMachine(accountId)?.status, 'running');

    // Compute time is recorded on suspend...
    clock += 30 * 60 * 1000;
    const suspended = ledger.markMachineSuspended(accountId);
    assert.equal(suspended.activeComputeSeconds, 1800);
    assert.equal(suspended.activeHours, 0.5);

    // ...and waking is never refused based on accumulated hours.
    ledger.markMachineAwake(accountId);
    clock += 2000 * 3600 * 1000;
    ledger.markMachineSuspended(accountId);
    assert.ok(ledger.getMachine(accountId)!.activeHours > 2000);
    assert.doesNotThrow(() => ledger.markMachineAwake(accountId));
    ledger.close();
  });

  it('derives distinct SHA-256 machineId and volumeId defaults for distinct did:dht accounts', () => {
    const ledger = new FleetLedger({ path: ':memory:' });
    try {
      const a = ledger.ensureMachine('did:dht:account-alpha-111111');
      const b = ledger.ensureMachine('did:dht:account-beta-222222');
      assert.notEqual(a.machineId, b.machineId);
      assert.notEqual(a.volumeId, b.volumeId);
      const expectedA = createHash('sha256').update('did:dht:account-alpha-111111').digest('hex').slice(0, 12);
      const expectedB = createHash('sha256').update('did:dht:account-beta-222222').digest('hex').slice(0, 12);
      assert.equal(a.machineId, `cf-wkr-${expectedA}`);
      assert.equal(a.volumeId, `vol_${expectedA}`);
      assert.equal(b.machineId, `cf-wkr-${expectedB}`);
      assert.equal(b.volumeId, `vol_${expectedB}`);
    } finally {
      ledger.close();
    }
  });
});
