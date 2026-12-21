import assert from 'node:assert/strict';
import test from 'node:test';
import { computePurgePreview, PURGE_PLAN_ALGORITHM, purgeTargetDigest } from '@briand/shared/purge-plan';
import { FleetLedger } from './fleet-ledger.js';
import { legacyProposal, seedLegacyWorker } from './test-support/legacy-workers.js';
import { CloudCoordinator } from './cloud-coordinator.js';

test('computePurgePreview (inverse-dependency/v1) cascades through evidence citations and worker nodes without deleting newer owner corrections (AE6)', async () => {
  // E1 produced wrong claim C1 ("Budget is $5k").
  // Owner later corrected C1 to C2 ("Budget is $8k", supersedesId: C1) from a newer message E2.
  // Derived memory D1 cited C1 in its evidence.
  // Worker Alpha in Lot #1 had a draft proposal citing C1.
  const memories = [
    {
      id: 'claim-c1',
      content: 'Remodel budget is $5,000.',
      category: 'project',
      kind: 'constraint' as const,
      status: 'superseded' as const,
      slotKey: 'remodel:budget',
      sourceMessageId: 'evidence-e1',
      evidence: [{ conversationId: 'conv-1', messageId: 'evidence-e1' }],
      supersededById: 'claim-c2',
    },
    {
      id: 'claim-c2',
      content: 'Remodel budget is $8,000.',
      category: 'project',
      kind: 'constraint' as const,
      status: 'confirmed' as const,
      slotKey: 'remodel:budget',
      supersedesId: 'claim-c1',
      sourceMessageId: 'evidence-e2',
      evidence: [{ conversationId: 'conv-1', messageId: 'evidence-e2' }],
    },
    {
      id: 'derived-d1',
      content: 'Allocated $3,000 of the $5,000 budget to cabinetry.',
      category: 'project',
      kind: 'fact' as const,
      status: 'unreviewed' as const,
      evidence: [{ recordId: 'claim-c1', excerpt: 'Based on $5,000 budget' }],
    },
  ];

  const plan = computePurgePreview({
    target: { type: 'memory', id: 'claim-c1', label: 'Remodel budget is $5,000.' },
    memories,
    indexChunkCountByRecordId: new Map([
      ['claim-c1', 2],
      ['derived-d1', 3],
      ['claim-c2', 2],
    ]),
    workerNodes: [
      {
        slotIndex: 1,
        workerName: 'Worker Alpha',
        context: {
          schemaVersion: 1,
          workerDid: 'did:dht:worker-alpha',
          slotIndex: 1,
          name: 'Worker Alpha',
          role: 'Research Worker',
          summary: 'Drafted cabinetry plan under $5,000 budget.',
          workingState: {
            lastRunId: 'run-c1',
            lastProposalId: 'prop-c1',
            lastSourceRecordIds: ['claim-c1'],
          },
          updatedAt: '2026-11-09T10:00:00Z',
        },
        memories: [
          {
            id: 'worker-mem-1',
            schemaVersion: 1,
            content: 'Working note citing C1',
            category: 'node-memory',
            sourceRecordIds: ['claim-c1'],
            updatedAt: '2026-11-09T10:00:00Z',
          },
        ],
        proposals: [
          {
            id: 'prop-c1',
            schemaVersion: 1,
            proposalId: 'prop-c1',
            runId: 'run-c1',
            workerDid: 'did:dht:worker-alpha',
            slotIndex: 1,
            title: 'Worker Alpha: $5k remodel breakdown',
            summary: 'Breakdown based on $5k budget',
            targetProtocol: 'https://briand.app/modules/briand/v1',
            targetPath: 'memory',
            recordData: { content: 'Breakdown based on $5k budget' },
            diffSummary: '+1 memory',
            status: 'pending',
            sourceRecordIds: ['claim-c1'],
            createdAt: '2026-11-09T10:00:00Z',
          },
        ],
        actions: [
          {
            schemaVersion: 1,
            runId: 'run-c1',
            stepIndex: 1,
            kind: 'dwn_read',
            summary: 'Read claim-c1',
            recordIds: ['claim-c1'],
            createdAt: '2026-11-09T10:00:00Z',
          },
        ],
      },
    ],
  });

  assert.equal(plan.algorithm, PURGE_PLAN_ALGORITHM);
  assert.deepEqual(plan.primaryMemoryIds, ['claim-c1']);
  assert.deepEqual(plan.derivedMemoryIds, ['derived-d1']);
  assert.deepEqual(plan.allMemoryIds.sort(), ['claim-c1', 'derived-d1']);
  assert.equal(
    plan.allMemoryIds.includes('claim-c2'),
    false,
    'Newer owner-corrected head C2 must NEVER be purged when forgetting predecessor C1.',
  );
  assert.equal(plan.estimatedIndexPassages, 5);
  assert.equal(plan.workerNodeImpacts.length, 1);
  assert.equal(plan.workerNodeImpacts[0].workerName, 'Worker Alpha');
  assert.equal(plan.workerNodeImpacts[0].proposalsCount, 1);
  assert.equal(plan.workerNodeImpacts[0].memoriesCount, 1);
  assert.equal(plan.workerNodeImpacts[0].contextScrubbed, true);
  assert.match(
    plan.summaryText,
    /This will remove 1 derived memory, 5 local search passages, 1 draft in Worker Alpha’s workspace\./,
  );

  // Domain-separated SHA-256 digests never leak plaintext IDs
  const d1 = await purgeTargetDigest('memory', 'claim-c1');
  const d2 = await purgeTargetDigest('conversation', 'claim-c1');
  assert.match(d1, /^[a-f0-9]{64}$/);
  assert.notEqual(d1, d2);
});

test('CloudCoordinator.purgeForgetSetFromWorkers scrubs matching legacy proposals and context summaries while preserving unrelated worker nodes', async () => {
  const fleetLedger = new FleetLedger({ path: ':memory:' });
  const coordinator = new CloudCoordinator({ fleetLedger, idleTimeoutMs: 60_000 });
  try {
    const accountId = 'did:dht:purge-owner';
    seedLegacyWorker(coordinator, fleetLedger, {
      accountId,
      slotIndex: 1,
      workerDid: 'did:dht:worker-alpha-01',
      name: 'Worker Alpha',
      role: 'Research Worker',
      proposals: [
        legacyProposal({
          proposalId: 'prop-alpha',
          workerDid: 'did:dht:worker-alpha-01',
          slotIndex: 1,
          title: 'Remodel plan',
          summary: 'Remodel budget is $5,000.',
          sourceRecordIds: ['claim-c1'],
        }),
      ],
    });
    seedLegacyWorker(coordinator, fleetLedger, {
      accountId,
      slotIndex: 2,
      workerDid: 'did:dht:worker-beta-02',
      name: 'Worker Beta',
      role: 'Comparison Worker',
      proposals: [
        legacyProposal({
          proposalId: 'prop-beta',
          workerDid: 'did:dht:worker-beta-02',
          slotIndex: 2,
          title: 'Remodel plan',
          summary: 'Remodel budget is $8,000.',
          sourceRecordIds: ['claim-c2'],
        }),
      ],
    });

    const purged = coordinator.purgeForgetSetFromWorkers(accountId, {
      recordIds: ['claim-c1', 'derived-d1'],
    });
    assert.equal(purged.totalPurgedProposals, 1);
    assert.equal(purged.totalScrubbedContexts, 1);
    assert.equal(purged.nodes[0].workerDid, 'did:dht:worker-alpha-01');
    assert.equal(purged.nodes[0].purgedProposals, 1);
    assert.equal(purged.nodes[0].scrubbedContext, true);

    const alphaAfter = coordinator.getWorkerNodeState(accountId, 1);
    assert.equal(alphaAfter.proposals.length, 0);
    assert.doesNotMatch(alphaAfter.context.summary, /\$5,000/);

    // Worker Beta's node citing C2 ($8,000) remains completely intact!
    const betaAfter = coordinator.getWorkerNodeState(accountId, 2);
    assert.equal(betaAfter.proposals.length, 1);
    assert.deepEqual(betaAfter.proposals[0].sourceRecordIds, ['claim-c2']);
  } finally {
    await coordinator.close();
    fleetLedger.close();
  }
});
