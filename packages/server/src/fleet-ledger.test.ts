import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DidDht } from '@enbox/dids';
import { WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { syntheticAccountGrant } from '@briand/shared/synthetic-account';
import { verifyWorkloadGrantProof } from './account-proof.js';
import { FleetLedger } from './fleet-ledger.js';
import { loadOrCreateGatewaySigningKey } from './gateway-signing-key.js';

describe('Workload Account Proofs and Machine Ledger', () => {
  it('verifies owner-signed workspace write grants', async () => {
    const owner = await DidDht.create({ options: { publish: false } });
    const delegate = await DidDht.create({ options: { publish: false } });
    const expiresAt = Date.now() + 60_000;
    const { grant } = await syntheticAccountGrant(delegate.uri, {
      owner,
      expiresAt,
      management: true,
    });

    const verified = await verifyWorkloadGrantProof(grant, owner.uri, delegate.uri);
    assert.equal(verified.ownerDid, owner.uri);
    assert.equal(verified.granteeDid, delegate.uri);
    assert.equal(verified.protocol, WORKSPACE_PROTOCOL_URI);
    assert.equal(verified.expiresAt, expiresAt);
  });

  it('tracks machine state and compute time without ever blocking work on usage', () => {
    let clock = Date.parse('2026-11-06T00:00:00.000Z');
    const ledger = new FleetLedger({ path: ':memory:', now: () => clock });
    const accountId = 'did:dht:owner-fleet-1';

    const machine = ledger.ensureMachine(accountId);
    assert.equal(machine.status, 'suspended');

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

  it('persists queued machine operations with dedupe-key replacement and seals the Gateway signing key under master secret', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'enbox-fleet-durable-'));
    try {
      const opsPath = join(dir, 'ops.sqlite');
      const first = new FleetLedger({ path: opsPath });
      first.enqueueMachineOp({ accountId: 'did:example:a', kind: 'purge', payload: { recordIds: ['r1'] } });
      first.enqueueMachineOp({ accountId: 'did:example:a', kind: 'purge', payload: { recordIds: ['r2'] } });
      first.enqueueMachineOp({ accountId: 'did:example:a', kind: 'session', dedupeKey: 'ctx', payload: { v: 1 } });
      first.enqueueMachineOp({ accountId: 'did:example:a', kind: 'session', dedupeKey: 'ctx', payload: { v: 2 } });
      first.close();

      const reopened = new FleetLedger({ path: opsPath });
      try {
        const purges = reopened.listMachineOps<{ recordIds: string[] }>('did:example:a', 'purge');
        assert.deepEqual(
          purges.map(op => op.payload.recordIds[0]),
          ['r1', 'r2'],
        );
        const sessions = reopened.listMachineOps<{ v: number }>('did:example:a', 'session');
        assert.equal(sessions.length, 1);
        assert.equal(sessions[0].payload.v, 2);
        assert.equal(reopened.countMachineOps('did:example:a'), 3);

        reopened.deleteMachineOp(purges[0].opId);
        reopened.deleteMachineOp(sessions[0].opId);
        assert.equal(reopened.countMachineOps('did:example:a'), 1);
        assert.equal(reopened.countMachineOps('did:example:b'), 0);
      } finally {
        reopened.close();
      }

      const keysPath = join(dir, 'keys.sqlite');
      const master = Buffer.from('hardening-master-key-0123456789abcdef', 'utf8');
      const ledger = new FleetLedger({ path: keysPath });
      try {
        const created = await loadOrCreateGatewaySigningKey(ledger, master);
        const reloaded = await loadOrCreateGatewaySigningKey(ledger, master);
        assert.deepEqual(reloaded.publicKeyJwk, created.publicKeyJwk);
        const ro = new DatabaseSync(keysPath, { readOnly: true });
        try {
          const dumped = JSON.stringify(ro.prepare('SELECT * FROM fleet_gateway_keys').all());
          assert.ok(!dumped.includes('"d":'), 'no plaintext private key at rest');
        } finally {
          ro.close();
        }
        await assert.rejects(() =>
          loadOrCreateGatewaySigningKey(ledger, Buffer.from('wrong-master-key-0123456789abcdef')),
        );
      } finally {
        ledger.close();
      }

      const ephemeral = new FleetLedger({ path: ':memory:' });
      try {
        const a = await loadOrCreateGatewaySigningKey(ephemeral, undefined);
        const b = await loadOrCreateGatewaySigningKey(ephemeral, undefined);
        assert.notDeepEqual(a.publicKeyJwk, b.publicKeyJwk, 'without a master secret nothing is persisted');
        assert.equal(ephemeral.getGatewaySigningKey(), undefined);
      } finally {
        ephemeral.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
