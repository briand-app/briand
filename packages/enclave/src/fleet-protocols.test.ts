import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  WorkerFleetProtocol,
  WORKER_FLEET_PROTOCOL_URI,
} from '@briand/shared/worker-fleet-protocol';
import { DataProtocol } from '@briand/shared/data-protocol';
import { FLEET_TIERS, estimateMonthlyInfraCost, isFleetTierId } from '@briand/shared/fleet-tiers';
import {
  attestWorkloadSocket,
  buildCoordinatorSpiffeId,
  buildWorkerSpiffeId,
  STANDARD_CAPABILITIES,
  type WorkloadRegistrationEntry,
} from '@briand/shared/capability-contract';

const capabilitySpiffeId = (ownerHash: string, capability: string) =>
  `spiffe://enbox.id/owner/${ownerHash}/capability/${capability}`;

describe('U1: Generic Worker-Fleet & Worker-Node Protocols, SPIFFE/SPIRE Lineage, and Standard + User Capabilities', () => {
  it('defines the encrypted worker-fleet/v1 protocol', () => {
    assert.equal(WORKER_FLEET_PROTOCOL_URI, 'https://enbox.id/protocols/worker-fleet/v1');
    assert.equal(WorkerFleetProtocol.definition.module, WORKER_FLEET_PROTOCOL_URI);
    assert.equal(WorkerFleetProtocol.definition.published, false);
    assert.equal(WorkerFleetProtocol.definition.types.machine.encryptionRequired, true);
    assert.equal(WorkerFleetProtocol.definition.types.worker.encryptionRequired, true);
    assert.equal(WorkerFleetProtocol.definition.types.workflow.encryptionRequired, true);
    assert.equal(WorkerFleetProtocol.definition.types.capability.encryptionRequired, true);
    assert.equal(WorkerFleetProtocol.definition.types.connector.encryptionRequired, true);
    assert.equal(DataProtocol.definition.types.purge.encryptionRequired, true);
  });

  it('models upgradable tiers and calculates worker unit economics accurately', () => {
    assert.equal(isFleetTierId('starter'), true);
    assert.equal(isFleetTierId('enterprise'), false);

    const starter = FLEET_TIERS.starter;
    assert.equal(starter.monthlyPriceUsd, 5);
    assert.equal(starter.cpus, 2);
    assert.equal(starter.memoryMb, 2048);
    assert.equal(starter.maxLots, 20);
    assert.equal(starter.maxConcurrentLots, 4);
    assert.equal(starter.volumeGb, 2);
    assert.equal(starter.includedInferenceUsd, 1.25);

    const idleEstimate = estimateMonthlyInfraCost('starter', 0);
    assert.equal(idleEstimate.storageCostUsd, 0.38);
    assert.equal(idleEstimate.computeCostUsd, 0);
    assert.equal(idleEstimate.totalInfraCostUsd, 0.38);
    assert.equal(idleEstimate.breakEvenActiveHours, 252);

    const dailyTwoHours = estimateMonthlyInfraCost('starter', 60);
    assert.equal(dailyTwoHours.totalInfraCostUsd, 1.48);

    assert.equal(FLEET_TIERS.builder.maxLots, 50);
    assert.equal(FLEET_TIERS.pro.maxLots, 100);
  });

  it('attests Worker sockets via SPIFFE/SPIRE cgroup selectors and SPIRE registration entries', () => {
    const ownerHash = createHash('sha256').update('did:dht:owner123').digest('hex');
    const workerDid = 'did:dht:worker03';
    const parentSpiffeId = buildCoordinatorSpiffeId(ownerHash, 'coordinator');
    const workerSpiffeId = buildWorkerSpiffeId(ownerHash, 3, workerDid);

    const registrationEntry: WorkloadRegistrationEntry = {
      entryId: 'spire-entry-lot-03',
      ownerDid: 'did:dht:owner123',
      parentSpiffeId,
      spiffeId: workerSpiffeId,
      slotIndex: 3,
      workerDid,
      selectors: {
        cgroupPath: '/lots/slot-03',
        slotIndex: 3,
        workerDid,
      },
      allowedCapabilities: ['inference', 'sandbox-parser', 'validator', 'aggregator'],
      allowedProtocols: ['https://briand.app/modules/briand/v1'],
      defaultTtlSeconds: 300,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const ok = attestWorkloadSocket(
      { pid: 4120, uid: 1000, gid: 1000, cgroupPath: '0::/lots/slot-03/worker.scope' },
      3,
      ownerHash,
      workerDid,
      registrationEntry,
    );
    assert.equal(ok.attested, true);
    assert.equal(ok.slotIndex, 3);
    assert.equal(ok.spiffeId, workerSpiffeId);
    assert.equal(ok.parentSpiffeId, parentSpiffeId);
    assert.equal(ok.registrationEntryId, 'spire-entry-lot-03');

    const wrongSlot = attestWorkloadSocket(
      { pid: 4120, uid: 1000, gid: 1000, cgroupPath: '0::/lots/slot-04/worker.scope' },
      3,
      ownerHash,
      workerDid,
      registrationEntry,
    );
    assert.equal(wrongSlot.attested, false);
    assert.match(wrongSlot.reason || '', /does not match expected lot selector/);

    assert.match(parentSpiffeId, /^spiffe:\/\/enbox\.id\/owner\/[a-f0-9]+\/coordinator\/coordinator$/);
  });

  it('defines the 6 Standard Capabilities', () => {
    const capIds = Object.keys(STANDARD_CAPABILITIES);
    assert.deepEqual(capIds, ['inference', 'search', 'media', 'sandbox-parser', 'validator', 'aggregator']);
    assert.equal(STANDARD_CAPABILITIES.inference.displayName, 'Reasoning & Synthesis');
    assert.equal(STANDARD_CAPABILITIES.search.displayName, 'Web Search');
    assert.equal(STANDARD_CAPABILITIES.media.displayName, 'Media Analysis');
    assert.equal(STANDARD_CAPABILITIES['sandbox-parser'].displayName, 'Document Parser');
    assert.equal(STANDARD_CAPABILITIES.validator.displayName, 'Schema Validator');
    assert.equal(STANDARD_CAPABILITIES.aggregator.displayName, 'Structured Aggregator');
  });

});
