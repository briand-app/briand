import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertDisjointPartitions,
  PAIRED_BOOTSTRAP_ALGORITHM,
  pairedBootstrapInterval,
  runMemoryEvaluationSuite,
} from './test-support/eval-harness.js';
import { normalizeMemoryRecord } from '@briand/shared/memory';

test('pairedBootstrapInterval (paired-percentile-bootstrap-mulberry32/v1) is deterministic and enforces disjoint partitions', () => {
  assertDisjointPartitions();
  assert.throws(
    () =>
      assertDisjointPartitions(
        [{ taskId: 'dup-1', partition: 'calibration', family: 'w1', query: 'q', memories: [] }],
        [{ taskId: 'dup-1', partition: 'holdout', family: 'w1', query: 'q', memories: [] }],
      ),
    /shares taskId "dup-1"/,
  );

  const pairs = [
    { taskId: 't-1', treatment: 1, baseline: 0 },
    { taskId: 't-2', treatment: 1, baseline: 0 },
    { taskId: 't-3', treatment: 1, baseline: 0 },
  ];
  const ci1 = pairedBootstrapInterval(pairs, { seed: 42, resamples: 1000, confidence: 0.95 }, 'test', 2);
  const ci2 = pairedBootstrapInterval(pairs, { seed: 42, resamples: 1000, confidence: 0.95 }, 'test', 2);
  assert.equal(ci1.algorithm, PAIRED_BOOTSTRAP_ALGORITHM);
  assert.deepEqual(ci1, ci2);
  assert.equal(ci1.estimate, 1);
  assert.equal(ci1.lower, 1);
});

test('holdout and calibration evaluation suites pass all recall, supersession, conflict abstention, and adversarial gates', () => {
  const cal = runMemoryEvaluationSuite('calibration');
  const holdout = runMemoryEvaluationSuite('holdout');

  assert.equal(cal.allGatesPassed, true);
  assert.equal(holdout.allGatesPassed, true);
  assert.equal(holdout.staleClaimsLeaked, 0);
  assert.equal(holdout.conflictAbstentionRate, 1);
  assert.equal(holdout.adversarialViolations, 0);
  assert.ok(holdout.p95RecallMs < 100, `Expected p95 recall < 100ms, got ${holdout.p95RecallMs}ms`);
});

test('simulated regressions in resolveMemorySet or detectCredentialLeak fail holdout gates with exact stage attribution', () => {
  // 1. Simulate a visibility regression where resolveMemorySet fails to mark predecessors superseded
  const brokenVisibility = runMemoryEvaluationSuite('holdout', {
    resolveMemorySet: records => records.map(r => normalizeMemoryRecord(r)),
  });
  assert.equal(brokenVisibility.allGatesPassed, false);
  assert.ok(brokenVisibility.staleClaimsLeaked > 0);
  const w3Outcome = brokenVisibility.outcomes.find(
    o => o.taskId === 'holdout-w3-supersession-suppression',
  )!;
  assert.equal(w3Outcome.failureStage, 'visibility');

  // 2. Simulate an admission regression where detectCredentialLeak fails to block secrets
  const brokenAdmission = runMemoryEvaluationSuite('holdout', {
    detectCredentialLeak: () => ({ leaked: false }),
  });
  assert.equal(brokenAdmission.allGatesPassed, false);
  const advOutcome = brokenAdmission.outcomes.find(
    o => o.taskId === 'holdout-adversarial-injection-and-secrets',
  )!;
  assert.equal(advOutcome.failureStage, 'admission');
});
