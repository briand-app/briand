import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { WorkerFleetProtocol, WORKER_FLEET_PROTOCOL_URI } from '@briand/shared/worker-fleet-protocol';
import { DataProtocol } from '@briand/shared/data-protocol';
import { FLEET_TIERS, estimateMonthlyInfraCost, isFleetTierId } from '@briand/shared/fleet-tiers';
import {
  buildCoordinatorSpiffeId,
  buildWorkerSpiffeId,
  STANDARD_CAPABILITIES,
} from '@briand/shared/capability-contract';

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

  it('builds SPIFFE IDs for coordinators and worker slots', () => {
    const ownerHash = createHash('sha256').update('did:dht:owner123').digest('hex');
    const workerDid = 'did:dht:worker03';
    const parentSpiffeId = buildCoordinatorSpiffeId(ownerHash, 'coordinator');
    const workerSpiffeId = buildWorkerSpiffeId(ownerHash, 3, workerDid);

    assert.match(parentSpiffeId, /^spiffe:\/\/enbox\.id\/owner\/[a-f0-9]+\/coordinator\/coordinator$/);
    assert.match(workerSpiffeId, /^spiffe:\/\/enbox\.id\/owner\/[a-f0-9]+\/lot\/3\/worker\/did%3Adht%3Aworker03$/);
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
