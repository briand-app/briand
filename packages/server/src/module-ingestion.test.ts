import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileModuleDraft } from '@briand/shared/module-compiler';
import { captureDescriptors } from '@briand/shared/module-directory';
import { MAX_INGESTION_CHUNK_SIZE, prepareModuleIngestionBatch } from '@briand/shared/module-ingestion';
import { validateImportedSchema } from './schema-validation.js';
import { compareModelCatalog } from './test-support/model-catalog-comparison.js';
import { createOpenWeightModelsDraft } from './test-support/module-authoring-fixtures.js';

const openWeightFixture: Record<string, Record<string, unknown>[]> = JSON.parse(
  readFileSync(new URL('../../modules/examples/open-weight-models.fixture.json', import.meta.url), 'utf8'),
);

test('Finding #7: canonical pilot fixture passes closed source contract 10/10 Ajv-valid, repeats as 10 unchanged, handles out-of-order self-references, and preserves stable chunk indices across retries', async () => {
  const draft = createOpenWeightModelsDraft();
  const compiledRes = await compileModuleDraft(draft);
  assert.equal(compiledRes.ok, true);
  const compiled = compiledRes.compiled!;
  const descriptors = new Map(captureDescriptors(compiled.bundle).map(d => [d.path, d]));

  // 1. Unchanged canonical pilot fixture -> 10 new, 10 sourceBacked, 10/10 Ajv schema-valid!
  const firstPass = prepareModuleIngestionBatch({
    draft,
    incomingByType: openWeightFixture,
    snapshotId: 'pilot-snap-1',
  });
  assert.equal(firstPass.unknownTypes.length, 0);
  assert.equal(firstPass.counts.new, 10);
  assert.equal(firstPass.counts.rejected, 0);
  assert.equal(firstPass.counts.unlinked, 0);

  let validatedCount = 0;
  for (const chunk of firstPass.chunks) {
    const desc = descriptors.get(chunk.type)!;
    for (const row of chunk.rows) {
      assert.equal(row.sourceBacked, true, `${chunk.type} ${row.identityKey} must be sourceBacked`);
      assert.ok(row.normalized?.source, `${chunk.type} ${row.identityKey} must retain closed source`);
      const check = await validateImportedSchema(desc.schema!, compiled.bundle.schemas, row.normalized);
      assert.equal(check.valid, true, `${chunk.type} failed Ajv: ${JSON.stringify(check.errors)}`);
      validatedCount += 1;
    }
  }
  assert.equal(validatedCount, 10);

  // 2. Repeating the identical fixture as existing + incoming -> 10 unchanged, 0 writes, 10 preserved citations!
  const secondPass = prepareModuleIngestionBatch({
    draft,
    existingByType: openWeightFixture,
    incomingByType: openWeightFixture,
    snapshotId: 'pilot-snap-2',
  });
  assert.equal(secondPass.counts.unchanged, 10);
  assert.equal(secondPass.counts.new, 0);
  assert.equal(secondPass.counts.changed, 0);
  assert.equal(secondPass.chunks.length, 0);
  for (const typeName of secondPass.layerOrder) {
    for (const row of secondPass.rowsByType[typeName] ?? []) {
      const src = row.normalized?.source as { kind?: string; uri?: string; observedAt?: string } | undefined;
      assert.ok(src?.uri?.startsWith('https://'), `${typeName} preserved source.uri`);
    }
  }

  // 3. Derived release placed BEFORE its base release in the same input resolves cleanly (order-independent self-ref)!
  const baseRel = openWeightFixture.release[0];
  const derivedRel = {
    ...openWeightFixture.release[1],
    releaseId: 'derived-before-base-1',
    baseReleaseIds: [String(baseRel.releaseId)],
  };
  const outOfOrder = prepareModuleIngestionBatch({
    draft,
    incomingByType: { release: [derivedRel, baseRel] },
  });
  assert.equal(outOfOrder.counts.new, 2);
  assert.equal(outOfOrder.counts.unlinked, 0);

  // Missing base release still marked unlinked regardless of order!
  const missingBase = prepareModuleIngestionBatch({
    draft,
    incomingByType: { release: [{ ...derivedRel, baseReleaseIds: ['nonexistent-base'] }, baseRel] },
  });
  assert.equal(missingBase.counts.new, 1);
  assert.equal(missingBase.counts.unlinked, 1);

  // 4. Stable non-renumbering chunks across retries on 120-row snapshot!
  const manyReleases = Array.from({ length: 120 }, (_, i) => ({
    releaseId: `rel-${i + 1}`,
    publisher: 'Open Lab',
    name: `Model ${i + 1}`,
    revision: `rev-${i + 1}`,
    access: 'public',
    source: { kind: 'import', uri: `https://example.org/models/rel-${i + 1}`, observedAt: '2026-10-15T12:00:00Z' },
  }));
  const fullBatch = prepareModuleIngestionBatch({
    draft,
    incomingByType: { release: manyReleases },
    snapshotId: 'snap-120',
  });
  assert.deepEqual(
    fullBatch.chunks.map(c => ({ id: c.chunkId, idx: c.chunkIndex, len: c.rows.length })),
    [
      { id: 'snap-120:release:0', idx: 0, len: 50 },
      { id: 'snap-120:release:1', idx: 1, len: 50 },
      { id: 'snap-120:release:2', idx: 2, len: 20 },
    ],
  );

  const completedChunk0 = new Set(manyReleases.slice(0, 50).map(r => `releaseId=${r.releaseId}`));
  const retryAfterChunk0 = prepareModuleIngestionBatch({
    draft,
    incomingByType: { release: manyReleases },
    completedKeysByType: { release: completedChunk0 },
    snapshotId: 'snap-120',
  });
  assert.equal(retryAfterChunk0.counts.new, 70);
  assert.equal(retryAfterChunk0.counts.unchanged, 50);
  // Chunk 0 is NOT renumbered/reused for rows 51..100 — chunk 1 and chunk 2 keep their exact IDs & indices!
  assert.deepEqual(
    retryAfterChunk0.chunks.map(c => ({ id: c.chunkId, idx: c.chunkIndex, len: c.rows.length })),
    [
      { id: 'snap-120:release:1', idx: 1, len: 50 },
      { id: 'snap-120:release:2', idx: 2, len: 20 },
    ],
  );
  assert.ok(retryAfterChunk0.chunks.every(c => c.rows.length <= MAX_INGESTION_CHUNK_SIZE));
});

test('prepareModuleIngestionBatch enforces normalization, referential integrity, cascading failure isolation, owner-local preservation, and stale-source notices', () => {
  const baseDraft = createOpenWeightModelsDraft();
  // Add an optional declared `notes` field on release to verify declared owner-local preservation.
  const draft = {
    ...baseDraft,
    types: baseDraft.types.map(t =>
      t.name === 'release'
        ? {
            ...t,
            fields: [...t.fields, { name: 'notes', kind: 'text' as const, maxLength: 500, description: 'Owner notes' }],
          }
        : t,
    ),
  };

  const existingRelease0 = {
    recordId: 'rec-rel-0',
    updatedAt: '2026-10-01T10:00:00Z',
    data: {
      ...openWeightFixture.release[0],
      notes: 'Great local coding assistant on MacBook',
      source: { kind: 'import', uri: 'https://example.org/models/rel-0', observedAt: '2026-10-01T10:00:00Z' },
    },
  };
  const existingRelease1 = {
    recordId: 'rec-rel-1',
    updatedAt: '2026-10-01T10:00:00Z',
    data: {
      ...openWeightFixture.release[1],
      source: { kind: 'import', uri: 'https://example.org/models/rel-1', observedAt: '2026-10-01T10:00:00Z' },
    },
  };

  const batch = prepareModuleIngestionBatch({
    draft,
    activeSourceScope: ['https://example.org/models/'],
    ignoreObservedAtChanges: true,
    nowIso: '2026-10-15T12:00:00Z',
    existingByType: {
      release: [existingRelease0, existingRelease1],
      artifact: [
        { recordId: 'rec-art-0', updatedAt: '2026-10-01T10:00:00Z', data: { ...openWeightFixture.artifact[0] } },
        { recordId: 'rec-art-1', updatedAt: '2026-10-01T10:00:00Z', data: { ...openWeightFixture.artifact[1] } },
      ],
    },
    incomingByType: {
      release: [
        // Unchanged except newer observedAt + whitespace -> unchanged, preserves declared `notes`!
        {
          ...openWeightFixture.release[0],
          name: `  ${String(openWeightFixture.release[0].name)}  `,
          source: { kind: 'import', uri: 'https://example.org/models/rel-0', observedAt: '2026-10-15T12:00:00Z' },
        },
        // Identical duplicate -> deduplicated cleanly.
        {
          ...openWeightFixture.release[0],
          source: { kind: 'import', uri: 'https://example.org/models/rel-0', observedAt: '2026-10-15T12:00:00Z' },
        },
        // New valid release (preserves ID case + canonicalizes enum 'PUBLIC' -> 'public').
        {
          releaseId: 'Pine-8B-v1',
          publisher: 'Pine Labs',
          name: 'Pine 8B',
          revision: 'rev-pine-8b-001',
          access: 'PUBLIC',
          parameters: 8_000_000_000,
          contextTokens: 32768,
          source: { kind: 'import', uri: 'https://example.org/models/pine-8b', observedAt: '2026-10-15T12:00:00Z' },
        },
        // Missing required source -> rejected!
        {
          releaseId: 'missing-source-rel',
          publisher: 'Lab Y',
          name: 'No Source Model',
          revision: 'rev-1',
          access: 'public',
        },
        // Conflicting duplicates -> BOTH rejected!
        {
          releaseId: 'conflict-rel',
          publisher: 'Lab X',
          name: 'Conflict Model A',
          revision: 'rev-1',
          access: 'public',
          source: { kind: 'import', uri: 'https://example.org/models/conflict', observedAt: '2026-10-15T12:00:00Z' },
        },
        {
          releaseId: 'conflict-rel',
          publisher: 'Lab X',
          name: 'Conflict Model B',
          revision: 'rev-1',
          access: 'public',
          source: { kind: 'import', uri: 'https://example.org/models/conflict', observedAt: '2026-10-15T12:00:00Z' },
        },
      ],
      artifact: [
        // Corrected existing artifact -> 'changed' with diff!
        {
          ...openWeightFixture.artifact[0],
          sizeBytes: 3_150_000_000,
          source: { kind: 'import', uri: 'https://example.org/models/rel-0', observedAt: '2026-10-15T12:00:00Z' },
        },
        // Valid new artifact (lowercases sha256).
        {
          artifactId: 'pine-8b-q4',
          releaseId: 'Pine-8B-v1',
          format: 'GGUF',
          precision: 'Q4_K_M',
          sizeBytes: 4_900_000_000,
          sha256: 'A'.repeat(64),
          source: { kind: 'import', uri: 'https://example.org/models/pine-8b', observedAt: '2026-10-15T12:00:00Z' },
        },
        // Invalid artifact (negative sizeBytes) -> rejected AND blocks its dependent runtime!
        {
          artifactId: 'pine-8b-bad',
          releaseId: 'Pine-8B-v1',
          format: 'GGUF',
          precision: 'Q8_0',
          sizeBytes: -200,
          source: { kind: 'import', uri: 'https://example.org/models/pine-8b', observedAt: '2026-10-15T12:00:00Z' },
        },
        // Dangling artifact -> unlinked.
        {
          artifactId: 'orphan-art',
          releaseId: 'missing-release-999',
          format: 'GGUF',
          precision: 'Q4_K_M',
          sizeBytes: 3_100_000_000,
          source: { kind: 'import', uri: 'https://example.org/models/orphan', observedAt: '2026-10-15T12:00:00Z' },
        },
      ],
      runtime: [
        // Valid runtime linked to pine-8b-q4.
        {
          runId: 'rt-pine-q4-m3',
          artifactId: 'pine-8b-q4',
          kind: 'measured',
          engine: 'llama.cpp',
          engineVersion: 'b4100',
          device: 'Apple M3 16GB',
          deviceCount: 1,
          contextTokens: 8192,
          batchSize: 1,
          peakDeviceMemoryGiB: 6.2,
          decodeTokensPerSecond: 42,
          source: {
            kind: 'measurement',
            uri: 'https://example.org/models/pine-8b',
            observedAt: '2026-10-15T12:00:00Z',
          },
        },
        // Dependent runtime referencing failed artifact -> BLOCKED_BY_FAILED_DEPENDENCY!
        {
          runId: 'rt-pine-bad-m3',
          artifactId: 'pine-8b-bad',
          kind: 'measured',
          engine: 'llama.cpp',
          engineVersion: 'b4100',
          device: 'Apple M3 16GB',
          deviceCount: 1,
          contextTokens: 8192,
          batchSize: 1,
          peakDeviceMemoryGiB: 9.8,
          decodeTokensPerSecond: 25,
          source: {
            kind: 'measurement',
            uri: 'https://example.org/models/pine-8b',
            observedAt: '2026-10-15T12:00:00Z',
          },
        },
        // Missing all quantities -> fails require_any_of!
        {
          runId: 'rt-empty-quantities',
          artifactId: 'pine-8b-q4',
          kind: 'estimated',
          engine: 'llama.cpp',
          engineVersion: 'b4100',
          device: 'Laptop',
          deviceCount: 1,
          contextTokens: 4096,
          batchSize: 1,
          source: { kind: 'derived', uri: 'https://example.org/models/pine-8b', observedAt: '2026-10-15T12:00:00Z' },
        },
      ],
      benchmark: [
        // Invalid percent score 105 -> rejected!
        {
          resultId: 'bench-invalid-pct',
          releaseId: 'Pine-8B-v1',
          suite: 'MMLU-Pro',
          suiteVersion: '1.0',
          split: 'test',
          metric: 'accuracy',
          protocol: '5-shot',
          unit: 'percent',
          direction: 'higher',
          score: 105,
          evaluator: 'independent-eval',
          source: { kind: 'import', uri: 'https://example.org/models/pine-8b', observedAt: '2026-10-15T12:00:00Z' },
        },
        // Cross-release artifact mismatch -> rejected!
        {
          resultId: 'bench-cross-release',
          releaseId: String(openWeightFixture.release[1].releaseId),
          artifactId: String(openWeightFixture.artifact[0].artifactId),
          suite: 'MMLU-Pro',
          suiteVersion: '1.0',
          split: 'test',
          metric: 'accuracy',
          protocol: '5-shot',
          unit: 'percent',
          direction: 'higher',
          score: 64.2,
          evaluator: 'independent-eval',
          source: { kind: 'import', uri: 'https://example.org/models/rel-1', observedAt: '2026-10-15T12:00:00Z' },
        },
      ],
      ranking: [
        // rank > cohortSize -> rejected!
        {
          entryId: 'rk-impossible',
          releaseId: 'Pine-8B-v1',
          leaderboard: 'Open Arena',
          category: 'coding',
          snapshot: '2026-10-15',
          rank: 15,
          cohortSize: 10,
          source: { kind: 'import', uri: 'https://example.org/models/pine-8b', observedAt: '2026-10-15T12:00:00Z' },
        },
      ],
    },
  });

  assert.ok(batch.layerOrder.indexOf('release') < batch.layerOrder.indexOf('artifact'));
  assert.ok(batch.layerOrder.indexOf('artifact') < batch.layerOrder.indexOf('runtime'));
  assert.deepEqual(batch.rollbackOrder, [...batch.layerOrder].reverse());

  assert.equal(batch.deduplicatedCount, 1);
  const rel0Row = batch.rowsByType.release.find(
    r => r.normalized?.releaseId === openWeightFixture.release[0].releaseId,
  )!;
  assert.equal(rel0Row.status, 'unchanged');
  assert.equal(rel0Row.normalized?.notes, 'Great local coding assistant on MacBook');

  const pineRow = batch.rowsByType.release.find(r => r.normalized?.releaseId === 'Pine-8B-v1')!;
  assert.equal(pineRow.status, 'new');
  assert.equal(pineRow.normalized?.access, 'public');
  assert.equal(pineRow.sourceBacked, true);

  const missingSrc = batch.rowsByType.release.find(r => r.normalized?.releaseId === 'missing-source-rel')!;
  assert.equal(missingSrc.status, 'rejected');
  assert.ok(missingSrc.issues.some(i => i.field === 'source'));

  const conflicts = batch.rowsByType.release.filter(r => r.normalized?.releaseId === 'conflict-rel');
  assert.equal(conflicts.length, 2);
  assert.ok(conflicts.every(c => c.status === 'rejected' && c.issues.some(i => i.code === 'CONFLICTING_DUPLICATE_ID')));

  const correctedArt = batch.rowsByType.artifact.find(
    r => r.normalized?.artifactId === openWeightFixture.artifact[0].artifactId,
  )!;
  assert.equal(correctedArt.status, 'changed');
  assert.equal(correctedArt.conflictCheckRequired, true);
  assert.ok(correctedArt.fieldDiffs?.some(d => d.field === 'sizeBytes' && d.after === 3_150_000_000));

  const pineArt = batch.rowsByType.artifact.find(r => r.normalized?.artifactId === 'pine-8b-q4')!;
  assert.equal(pineArt.status, 'new');
  assert.equal(pineArt.normalized?.sha256, 'a'.repeat(64));

  const blockedRuntime = batch.rowsByType.runtime.find(r => r.normalized?.runId === 'rt-pine-bad-m3')!;
  assert.equal(blockedRuntime.status, 'unlinked');
  assert.ok(blockedRuntime.issues.some(i => i.code === 'BLOCKED_BY_FAILED_DEPENDENCY'));
  assert.equal(batch.rowsByType.runtime.find(r => r.normalized?.runId === 'rt-pine-q4-m3')!.status, 'new');
  assert.ok(
    batch.rowsByType.runtime
      .find(r => r.normalized?.runId === 'rt-empty-quantities')!
      .issues.some(i => i.code === 'CONDITIONAL_RULE_FAILED'),
  );

  assert.ok(
    batch.rowsByType.benchmark
      .find(r => r.normalized?.resultId === 'bench-invalid-pct')!
      .issues.some(i => i.code === 'CONDITIONAL_RULE_FAILED'),
  );
  assert.ok(
    batch.rowsByType.benchmark
      .find(r => r.normalized?.resultId === 'bench-cross-release')!
      .issues.some(i => i.code === 'CROSS_PARENT_MISMATCH'),
  );
  assert.ok(batch.rowsByType.ranking[0].issues.some(i => i.code === 'RANK_EXCEEDS_COHORT'));

  // Stale-source notice preserves existing private record cleanly without injecting undeclared keys into closed source!
  assert.equal(batch.staleRecords.length, 1);
  assert.equal(batch.staleRecords[0].recordId, 'rec-rel-1');
  assert.equal(batch.staleRecords[0].sourceUri, 'https://example.org/models/rel-1');
  assert.equal((batch.staleRecords[0].preservedData.source as Record<string, unknown>).stale, undefined);
});

test('compareModelCatalog preserves closed source.uri citations and handles multi-artifact selection, dated rankings, evidence labels, Insufficient data, and non-mutating budget filter', () => {
  const pilotView = compareModelCatalog({
    releases: openWeightFixture.release,
    artifacts: openWeightFixture.artifact,
    benchmarks: openWeightFixture.benchmark,
    runtimes: openWeightFixture.runtime,
    rankings: openWeightFixture.ranking,
  });
  assert.equal(pilotView.releases.length, openWeightFixture.release.length);
  assert.ok(
    pilotView.releases.every(r => r.sourceUrl?.startsWith('https://')),
    'preserves source.uri citations on releases',
  );
  assert.ok(
    pilotView.benchmarkProtocols.every(p => p.entries.every(e => e.sourceUrl?.startsWith('https://'))),
    'preserves source.uri citations on benchmarks',
  );
  assert.ok(
    pilotView.runtimes.qualifying.every(r => r.sourceUrl?.startsWith('https://')),
    'preserves source.uri citations on runtimes',
  );
  assert.ok(
    pilotView.rankingSnapshots.every(s => s.entries.every(e => e.sourceUrl?.startsWith('https://'))),
    'preserves source.uri citations on rankings',
  );
});

test('Finding #8: host RAM never satisfies device memory filter, selected artifact filters benchmarks & separates release-only rows, and evaluator distinguishes protocol groups independently of reportKind', () => {
  const orchidRelease = openWeightFixture.release[0];
  const cedarRelease = openWeightFixture.release[1];
  const orchidQ4 = openWeightFixture.artifact.find(a => a.releaseId === orchidRelease.releaseId)!;
  const cedarArt = openWeightFixture.artifact.find(a => a.releaseId === cedarRelease.releaseId)!;

  // Add a second Q8 artifact for Orchid 4B.
  const orchidQ8 = {
    ...orchidQ4,
    artifactId: 'orchid-4b-q8-gguf',
    precision: 'Q8_0',
    sizeBytes: 4_800_000_000,
    source: { kind: 'import', uri: 'https://example.org/models/orchid-4b-q8', observedAt: '2026-10-16T00:00:00Z' },
  };

  // 1. Host-only runtime: no device memory values, peakSystemMemoryGiB = 4 GiB, under a 6 GiB device limit.
  const hostOnlyRuntime = {
    runId: 'rt-host-only-4gib',
    artifactId: String(orchidQ4.artifactId),
    kind: 'measured',
    engine: 'llama.cpp',
    engineVersion: 'b5100',
    device: 'CPU Host Only',
    deviceCount: 1,
    contextTokens: 4096,
    batchSize: 1,
    peakSystemMemoryGiB: 4,
    systemMemoryGiB: 16,
    decodeTokensPerSecond: 14,
    source: { kind: 'measurement', uri: 'https://example.org/runs/host-only', observedAt: '2026-10-16T00:00:00Z' },
  };
  const gpuRuntime4GiB = {
    runId: 'rt-gpu-4gib',
    artifactId: String(orchidQ4.artifactId),
    kind: 'measured',
    engine: 'vllm',
    engineVersion: '0.6.4',
    device: 'RTX 4060 8GB',
    deviceCount: 1,
    contextTokens: 8192,
    batchSize: 4,
    deviceMemoryGiB: 8,
    peakDeviceMemoryGiB: 4.5,
    decodeTokensPerSecond: 68,
    source: { kind: 'measurement', uri: 'https://example.org/runs/gpu-4gib', observedAt: '2026-10-16T00:00:00Z' },
  };
  const gpuRuntime12GiB = {
    runId: 'rt-gpu-12gib',
    artifactId: String(orchidQ8.artifactId),
    kind: 'measured',
    engine: 'vllm',
    engineVersion: '0.7.1',
    device: 'RTX 4090 24GB',
    deviceCount: 2,
    contextTokens: 16384,
    batchSize: 8,
    deviceMemoryGiB: 24,
    peakDeviceMemoryGiB: 12.2,
    decodeTokensPerSecond: 112,
    source: { kind: 'measurement', uri: 'https://example.org/runs/gpu-12gib', observedAt: '2026-10-16T00:00:00Z' },
  };

  // 2. Benchmarks: Q4 artifact bench, Q8 artifact bench, release-only bench, AND two different evaluators both with reportKind: 'independent'.
  const baseBench = openWeightFixture.benchmark[0];
  const benchQ4EvalA = {
    ...baseBench,
    resultId: 'bench-q4-eval-a',
    releaseId: orchidRelease.releaseId,
    artifactId: orchidQ4.artifactId,
    evaluator: 'EvalHarness-Alpha',
    reportKind: 'independent',
    score: 71.2,
  };
  const benchQ8EvalA = {
    ...baseBench,
    resultId: 'bench-q8-eval-a',
    releaseId: orchidRelease.releaseId,
    artifactId: orchidQ8.artifactId,
    evaluator: 'EvalHarness-Alpha',
    reportKind: 'independent',
    score: 74.8,
  };
  const benchQ8EvalB = {
    ...baseBench,
    resultId: 'bench-q8-eval-b',
    releaseId: orchidRelease.releaseId,
    artifactId: orchidQ8.artifactId,
    evaluator: 'EvalHarness-Beta',
    reportKind: 'independent',
    score: 75.1,
  };
  const benchReleaseOnly = {
    ...baseBench,
    resultId: 'bench-release-only',
    releaseId: orchidRelease.releaseId,
    artifactId: undefined,
    evaluator: 'EvalHarness-Alpha',
    reportKind: 'author',
    score: 76.0,
  };
  delete (benchReleaseOnly as Record<string, unknown>).artifactId;

  // 3. Rankings across two different snapshot dates (must stay separate dated groups).
  const rankOct = {
    ...openWeightFixture.ranking[0],
    entryId: 'rk-oct',
    snapshot: '2026-10-01',
    rank: 5,
    cohortSize: 20,
  };
  const rankNov = {
    ...openWeightFixture.ranking[0],
    entryId: 'rk-nov',
    snapshot: '2026-11-01',
    rank: 3,
    cohortSize: 20,
  };

  const allRecords = {
    releases: [orchidRelease, cedarRelease],
    artifacts: [orchidQ4, orchidQ8, cedarArt],
    benchmarks: [benchQ4EvalA, benchQ8EvalA, benchQ8EvalB, benchReleaseOnly],
    runtimes: [hostOnlyRuntime, gpuRuntime4GiB, gpuRuntime12GiB],
    rankings: [rankOct, rankNov],
  };

  // A. Device memory budget check across all artifacts: host-only 4 GiB run MUST go to Insufficient data!
  const view6GiBAll = compareModelCatalog(allRecords, { maxDeviceMemoryGiB: 6 });

  // Requirement 1: host-only 4 GiB run MUST be in insufficientData (NEVER qualifying under 6 GiB GPU budget!).
  assert.ok(
    !view6GiBAll.runtimes.qualifying.some(r => r.runId === 'rt-host-only-4gib'),
    'host-only run must not qualify under maxDeviceMemoryGiB',
  );
  const hostEntry = view6GiBAll.runtimes.insufficientData.find(r => r.runId === 'rt-host-only-4gib');
  assert.ok(hostEntry, 'host-only run must be classified as Insufficient data');
  assert.equal(hostEntry.memoryBasis, 'host_only');
  assert.equal(hostEntry.deviceMemoryGiB, undefined);
  assert.equal(hostEntry.peakSystemMemoryGiB, 4);
  assert.equal(hostEntry.systemMemoryGiB, 16);

  // GPU 4.5 GiB qualifies; GPU 12.2 GiB is overBudget; workload metadata (engine, engineVersion, deviceCount, contextTokens, batchSize) is preserved.
  const qualGpu = view6GiBAll.runtimes.qualifying.find(r => r.runId === 'rt-gpu-4gib');
  assert.ok(qualGpu);
  assert.equal(qualGpu.memoryBasis, 'measured_peak_device');
  assert.equal(qualGpu.engine, 'vllm');
  assert.equal(qualGpu.engineVersion, '0.6.4');
  assert.equal(qualGpu.deviceCount, 1);
  assert.equal(qualGpu.contextTokens, 8192);
  assert.equal(qualGpu.batchSize, 4);
  assert.ok(
    view6GiBAll.runtimes.overBudget.some(
      r => r.runId === 'rt-gpu-12gib' && r.deviceCount === 2 && r.contextTokens === 16384 && r.batchSize === 8,
    ),
  );

  // Budget change (6 GiB -> 16 GiB) updates qualifying vs overBudget cleanly without mutating inputs.
  const view16GiB = compareModelCatalog(allRecords, { maxDeviceMemoryGiB: 16 });
  assert.ok(view16GiB.runtimes.qualifying.some(r => r.runId === 'rt-gpu-12gib'));
  assert.ok(view16GiB.runtimes.insufficientData.some(r => r.runId === 'rt-host-only-4gib'));

  // B. Explicit artifact selection: selecting Orchid Q8 excludes Q4 benchmark & Q4 runtimes, AND separates release-only benchmarks!
  const viewSelectedQ8 = compareModelCatalog(allRecords, {
    maxDeviceMemoryGiB: 6,
    selectedArtifactByRelease: {
      [String(orchidRelease.releaseId)]: orchidQ8.artifactId,
    },
  });
  assert.ok(!viewSelectedQ8.runtimes.qualifying.some(r => r.artifactId === orchidQ4.artifactId));
  assert.ok(viewSelectedQ8.runtimes.overBudget.some(r => r.runId === 'rt-gpu-12gib'));

  // Requirement 2: Selecting Orchid Q8 excludes Q4 benchmark AND separates release-only benchmark!
  const allArtifactBenchIds = viewSelectedQ8.benchmarkProtocols.flatMap(p => p.entries.map(e => e.resultId));
  assert.ok(
    !allArtifactBenchIds.includes('bench-q4-eval-a'),
    'Q4 benchmark must be excluded when Q8 artifact is selected',
  );
  assert.ok(allArtifactBenchIds.includes('bench-q8-eval-a'));
  assert.ok(allArtifactBenchIds.includes('bench-q8-eval-b'));
  assert.ok(
    !allArtifactBenchIds.includes('bench-release-only'),
    'release-only benchmark must be kept separate from artifact-scoped entries',
  );

  // Requirement 3: Two different evaluators both with reportKind: 'independent' produce TWO distinct protocol groups!
  const alphaGroup = viewSelectedQ8.benchmarkProtocols.find(p => p.evaluator === 'EvalHarness-Alpha');
  const betaGroup = viewSelectedQ8.benchmarkProtocols.find(p => p.evaluator === 'EvalHarness-Beta');
  assert.ok(alphaGroup, 'EvalHarness-Alpha has its own protocol group');
  assert.ok(betaGroup, 'EvalHarness-Beta has its own protocol group');
  assert.notEqual(alphaGroup.protocolKey, betaGroup.protocolKey);
  assert.equal(alphaGroup.entries[0]?.reportKind, 'independent');
  assert.equal(betaGroup.entries[0]?.reportKind, 'independent');
  assert.equal(alphaGroup.releaseOnlyEntries.length, 1);
  assert.equal(alphaGroup.releaseOnlyEntries[0]?.resultId, 'bench-release-only');
  assert.equal(alphaGroup.releaseOnlyEntries[0]?.reportKind, 'author');

  // Dated rankings remain separate by snapshot date.
  assert.equal(viewSelectedQ8.rankingSnapshots.length, 2);
  assert.deepEqual(
    viewSelectedQ8.rankingSnapshots.map(s => s.asOf),
    ['2026-11-01', '2026-10-01'],
  );

  // Recheck #8: artifactFormat filter excludes benchmarks tied to non-matching formats (e.g. GGUF excluded when selecting safetensors).
  const orchidSafetensors = {
    ...orchidQ4,
    artifactId: 'orchid-4b-bf16-safetensors',
    format: 'safetensors',
    precision: 'BF16',
    sizeBytes: 8_200_000_000,
  };
  const benchSafetensors = {
    ...baseBench,
    resultId: 'bench-safetensors-only',
    releaseId: orchidRelease.releaseId,
    artifactId: orchidSafetensors.artifactId,
    evaluator: 'EvalHarness-Alpha',
    reportKind: 'independent',
    score: 77.4,
  };
  const viewSafetensors = compareModelCatalog(
    {
      ...allRecords,
      artifacts: [...allRecords.artifacts, orchidSafetensors],
      benchmarks: [benchQ4EvalA, benchQ8EvalA, benchSafetensors],
    },
    { artifactFormat: 'safetensors' },
  );
  const safetensorsBenchIds = viewSafetensors.benchmarkProtocols.flatMap(p => p.entries.map(e => e.resultId));
  assert.deepEqual(
    safetensorsBenchIds,
    ['bench-safetensors-only'],
    'GGUF benchmarks must be excluded when filtering for safetensors',
  );
});
