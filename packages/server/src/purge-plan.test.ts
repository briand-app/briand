import assert from 'node:assert/strict';
import test from 'node:test';
import { computePurgePreview, PURGE_PLAN_ALGORITHM, purgeTargetDigest } from '@briand/shared/purge-plan';
import { ConfidentialWorkerCoordinator } from './confidential-worker-coordinator.js';

test('computePurgePreview (inverse-dependency/v1) cascades through evidence citations without deleting newer owner corrections (AE6)', async () => {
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
  assert.match(plan.summaryText, /This will remove 1 derived memory, 5 local search passages\./);

  // Domain-separated SHA-256 digests never leak plaintext IDs
  const d1 = await purgeTargetDigest('memory', 'claim-c1');
  const d2 = await purgeTargetDigest('conversation', 'claim-c1');
  assert.match(d1, /^[a-f0-9]{64}$/);
  assert.notEqual(d1, d2);
});

test('ConfidentialWorkerCoordinator.purgeOwner forgets matching background jobs and propagates forgotten IDs while preserving unrelated jobs', async () => {
  const accountId = 'did:dht:purge-owner';
  const forgottenCalls: Array<{ recordIds: readonly string[]; jobIds: readonly string[] }> = [];
  const coordinator = new ConfidentialWorkerCoordinator({
    ownerDid: accountId,
    executeDwn: async () => ({}),
    onForgetSources: (recordIds, jobIds) => {
      forgottenCalls.push({ recordIds, jobIds });
    },
  });
  try {
    const affected = coordinator.jobs.enqueue({
      ownerDid: accountId,
      kind: 'capture.records',
      title: 'Capture claim-c1',
      input: { sourceId: 'claim-c1', text: 'Budget is $5,000.' },
      idempotencyKey: 'purge-test-1',
    });
    const unrelated = coordinator.jobs.enqueue({
      ownerDid: accountId,
      kind: 'capture.records',
      title: 'Capture claim-c2',
      input: { sourceId: 'claim-c2', text: 'Budget is $8,000.' },
      idempotencyKey: 'purge-test-2',
    });

    const purged = await coordinator.purgeOwner(accountId, {
      recordIds: ['claim-c1', 'derived-d1'],
    });
    assert.equal(purged.ok, true);
    assert.equal(purged.forgottenCount, 1);
    assert.deepEqual(purged.forgottenJobIds, [affected.id]);
    assert.equal(coordinator.jobs.get(accountId, affected.id).stage, 'forgotten');
    assert.equal(coordinator.jobs.get(accountId, unrelated.id).status, 'queued');
    assert.equal(coordinator.jobs.isForgottenSource(accountId, 'claim-c1'), true);
    assert.equal(forgottenCalls.length, 1);
    assert.deepEqual(forgottenCalls[0]!.recordIds, ['claim-c1', 'derived-d1']);
    assert.deepEqual(forgottenCalls[0]!.jobIds, [affected.id]);
  } finally {
    await coordinator.close();
  }
});
