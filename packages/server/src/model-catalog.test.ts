import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { captureDescriptors, moduleFingerprintSource, rankModules } from '@briand/shared/module-directory';
import { reachableAppPaths } from '@briand/shared/personal-apps';
import { BriandProtocol } from '@briand/shared/briand-protocol';
import { BACKGROUND_CONTEXT_ID, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { protocolPaths, type ProtocolBundle } from '@briand/shared/record-schema';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { BackgroundJobLedger } from './background-jobs.js';
import { CaptureService } from './capture/index.js';
import {
  DelegatedDwnSessionPool,
  resolveCatalogBundleFromEnbox,
  type SealedDelegatedSessionPayload,
} from './mcp/stores/index.js';
import { validateImportedSchema } from './schema-validation.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { MicroAppArtifactStore } from './microapp-artifacts.js';

const MODEL_URI = 'https://briand.app/modules/examples/open-weight-models/v1';
const str = { type: 'string', minLength: 1, maxLength: 512 };
const sourceSchema = {
  type: 'object',
  additionalProperties: false,
  properties: { kind: str, uri: str, observedAt: { type: 'string', format: 'date-time' } },
  required: ['kind', 'uri', 'observedAt'],
};
const schemaOf = (
  name: string,
  properties: Record<string, unknown>,
  required: string[],
  extra: Record<string, unknown> = {},
) => ({
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: `${MODEL_URI}/schemas/${name}`,
  type: 'object',
  additionalProperties: false,
  properties: { ...properties, source: sourceSchema },
  required: [...required, 'source'],
  ...extra,
});
const bundle: ProtocolBundle = {
  id: 'open-weight-models',
  label: 'Open-weight models',
  description: 'Compare LLM releases, artifacts, benchmarks, hardware runtimes and leaderboard rankings.',
  source: 'imported',
  definition: {
    module: MODEL_URI,
    published: false,
    metadata: {
      title: 'Open-weight models',
      description: 'Compare LLM releases, artifacts, benchmarks, hardware runtimes and leaderboard rankings.',
    },
    types: Object.fromEntries(
      ['release', 'artifact', 'benchmark', 'runtime', 'ranking'].map(t => [
        t,
        { dataFormats: ['application/json'], encryptionRequired: true, schema: `${MODEL_URI}/schemas/${t}` },
      ]),
    ),
    structure: Object.fromEntries(
      ['release', 'artifact', 'benchmark', 'runtime', 'ranking'].map(t => [t, { $size: { max: 65536 } }]),
    ),
  },
  schemas: {
    [`${MODEL_URI}/schemas/release`]: schemaOf(
      'release',
      {
        releaseId: str,
        publisher: str,
        family: str,
        name: str,
        revision: str,
        contextTokens: { type: 'integer', minimum: 1 },
      },
      ['releaseId', 'publisher', 'family', 'name', 'revision', 'contextTokens'],
    ),
    [`${MODEL_URI}/schemas/artifact`]: schemaOf(
      'artifact',
      { artifactId: str, releaseId: str, format: str, precision: str, sizeBytes: { type: 'integer', minimum: 1 } },
      ['artifactId', 'releaseId', 'format', 'precision', 'sizeBytes'],
    ),
    [`${MODEL_URI}/schemas/benchmark`]: schemaOf(
      'benchmark',
      {
        resultId: str,
        releaseId: str,
        artifactId: str,
        suite: str,
        suiteVersion: str,
        split: str,
        metric: str,
        protocol: str,
        unit: { type: 'string', enum: ['percent', 'fraction'] },
        direction: { type: 'string', enum: ['higher', 'lower'] },
        score: { type: 'number' },
        evaluator: str,
      },
      [
        'resultId',
        'releaseId',
        'artifactId',
        'suite',
        'suiteVersion',
        'split',
        'metric',
        'protocol',
        'unit',
        'direction',
        'score',
        'evaluator',
      ],
      {
        if: { properties: { unit: { const: 'percent' } } },
        then: { properties: { score: { minimum: 0, maximum: 100 } } },
      },
    ),
    [`${MODEL_URI}/schemas/runtime`]: schemaOf(
      'runtime',
      {
        runId: str,
        artifactId: str,
        kind: { type: 'string', enum: ['measured', 'estimated'] },
        deviceCount: { type: 'integer', minimum: 1 },
        contextTokens: { type: 'integer', minimum: 1 },
        peakDeviceMemoryGiB: { type: 'number', minimum: 0 },
      },
      ['runId', 'artifactId', 'kind', 'deviceCount', 'contextTokens', 'peakDeviceMemoryGiB'],
    ),
    [`${MODEL_URI}/schemas/ranking`]: schemaOf(
      'ranking',
      {
        entryId: str,
        releaseId: str,
        leaderboard: str,
        category: str,
        snapshot: str,
        rank: { type: 'integer', minimum: 1 },
      },
      ['entryId', 'releaseId', 'leaderboard', 'category', 'snapshot', 'rank'],
    ),
  },
  capture: {
    keywords: ['open weight', 'LLM', 'benchmark', 'hardware', 'model comparison'],
    identityFields: {
      release: ['releaseId'],
      artifact: ['artifactId'],
      benchmark: ['resultId'],
      runtime: ['runId'],
      ranking: ['entryId'],
    },
    appViews: ['table', 'chart'],
  },
};
type Row = Record<string, unknown>;
const src1 = { kind: 'import', uri: 'https://catalog.example.org/orchid/1', observedAt: '2026-12-01T00:00:00Z' };
const src2 = { kind: 'import', uri: 'https://catalog.example.org/orchid/2', observedAt: '2026-12-01T00:00:00Z' };
const fixture: Record<string, Row[]> = {
  release: [
    {
      releaseId: 'example/Orchid-4B@r1',
      publisher: 'Example Lab',
      family: 'Orchid',
      name: 'Orchid 4B',
      revision: 'r1',
      contextTokens: 8192,
      source: src1,
    },
    {
      releaseId: 'example/Orchid-8B@r1',
      publisher: 'Example Lab',
      family: 'Orchid',
      name: 'Orchid 8B',
      revision: 'r1',
      contextTokens: 32768,
      source: src2,
    },
  ],
  artifact: [
    {
      artifactId: 'example/Orchid-4B@r1#gguf-q4',
      releaseId: 'example/Orchid-4B@r1',
      format: 'GGUF',
      precision: 'Q4_K_M',
      sizeBytes: 2_800_000_000,
      source: src1,
    },
    {
      artifactId: 'example/Orchid-8B@r1#gguf-q4',
      releaseId: 'example/Orchid-8B@r1',
      format: 'GGUF',
      precision: 'Q4_K_M',
      sizeBytes: 5_200_000_000,
      source: src2,
    },
  ],
  benchmark: [
    {
      resultId: 'example-eval-1',
      releaseId: 'example/Orchid-4B@r1',
      artifactId: 'example/Orchid-4B@r1#gguf-q4',
      suite: 'ExampleQA',
      suiteVersion: '1.1',
      split: 'test',
      metric: 'accuracy',
      protocol: 'zero-shot-greedy-v1',
      unit: 'percent',
      direction: 'higher',
      score: 71,
      evaluator: 'Example Lab',
      source: src1,
    },
    {
      resultId: 'example-eval-2',
      releaseId: 'example/Orchid-8B@r1',
      artifactId: 'example/Orchid-8B@r1#gguf-q4',
      suite: 'ExampleQA',
      suiteVersion: '1.1',
      split: 'test',
      metric: 'accuracy',
      protocol: 'zero-shot-greedy-v1',
      unit: 'percent',
      direction: 'higher',
      score: 78,
      evaluator: 'Example Lab',
      source: src2,
    },
  ],
  runtime: [
    {
      runId: 'example-run-1',
      artifactId: 'example/Orchid-4B@r1#gguf-q4',
      kind: 'measured',
      deviceCount: 1,
      contextTokens: 4096,
      peakDeviceMemoryGiB: 4.2,
      source: src1,
    },
    {
      runId: 'example-run-2',
      artifactId: 'example/Orchid-8B@r1#gguf-q4',
      kind: 'measured',
      deviceCount: 1,
      contextTokens: 4096,
      peakDeviceMemoryGiB: 7.1,
      source: src2,
    },
  ],
  ranking: [
    {
      entryId: 'example-ranking-1',
      releaseId: 'example/Orchid-4B@r1',
      leaderboard: 'Example Board',
      category: 'reasoning',
      snapshot: '2026-12-01',
      rank: 2,
      source: src1,
    },
    {
      entryId: 'example-ranking-2',
      releaseId: 'example/Orchid-8B@r1',
      leaderboard: 'Example Board',
      category: 'reasoning',
      snapshot: '2026-12-01',
      rank: 1,
      source: src2,
    },
  ],
};

test('a private model catalog survives import, delegated capture, comparison and a correction by release ID', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const sessionPool = new DelegatedDwnSessionPool({
    didResolver: f.harness.agent.did,
    rpcClient: f.rpc,
    backgroundWrites: true,
    tempRootDir: join(f.dir, 'models-pool'),
  });
  let currentSession: SealedDelegatedSessionPayload | undefined;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, 'models-outbox.sqlite'),
    acquire: async (_op, verify = false) => {
      const handle = await sessionPool.acquireHandle(
        {
          ownerDid: owner,
          contextId: BACKGROUND_CONTEXT_ID,
          grantGeneration: 1,
          allowedProtocols: f.allowedModules,
          session: currentSession!,
          backgroundWrites: true,
        },
        { verify, retain: true },
      );
      return {
        enbox: handle.enbox,
        allowedModules: f.allowedModules,
        release: () => sessionPool.releaseHandle(handle),
      };
    },
    resolveBundle: async (mod, enbox) =>
      internalWorkspaceBundle(mod) ?? resolveCatalogBundleFromEnbox(enbox, mod, true),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'jobs.sqlite'),
    secret: 'local-model-catalog-test-secret-0123456789',
  });
  try {
    const enbox = (await f.acquire()).enbox;
    await enbox.using(BriandProtocol).records.create('catalog', {
      from: owner,
      data: { key: 'imported-catalog', value: [bundle], updatedAt: new Date().toISOString() },
      tags: { key: 'imported-catalog' },
    });
    const module = bundle.definition.module;
    const paths = Object.keys(fixture).sort();
    assert.deepEqual(
      captureDescriptors(bundle)
        .map(p => p.path)
        .sort(),
      paths,
    );
    assert.deepEqual(reachableAppPaths(bundle, [bundle]).sort(), paths);
    const badScore = await validateImportedSchema(
      bundle.schemas[bundle.definition.types.benchmark.schema!]!,
      bundle.schemas,
      { ...fixture.benchmark[0], unit: 'percent', score: 101 },
    );
    assert.equal(badScore.valid, false);
    assert.ok(badScore.errors.some(issue => issue.instancePath === '/score'));

    await checkPreview(f.dir, bundle);
    await f.approveModule(bundle);
    // Like the browser, include the private definition in the delegated session. It isn't in the worker's static directory.
    const moduleRequests = [BriandProtocol.definition, bundle.definition].map(mod => ({
      module: mod,
      permissions: ['read', 'write'],
    })) as SealedDelegatedSessionPayload['moduleRequests'];
    currentSession = { ...f.sessionPayload, moduleRequests };
    const capture = new CaptureService({
      data: (_owner, op, context) => dwn.execute(op, context?.assertActive),
    });
    const directory = await capture.directory(owner);
    assert.equal(
      rankModules('Compare open-weight LLMs by hardware and benchmark', directory)[0]?.bundle.definition.module,
      module,
    );
    const imported = directory.filter(item => item.bundle.definition.module === module);
    assert.equal(imported.length, 1);
    assert.equal(imported[0].bundle.source, 'imported');

    async function save(sourceId: string, rows: Record<string, Row[]>) {
      const text = 'Save these model observations.';
      const candidates = Object.entries(rows).flatMap(([path, items]) =>
        items.map(data => ({ module, path, data, excerpt: text, confidence: 1 })),
      );
      const input = { source: 'site', sourceId, text, candidates };
      ledger.enqueue({ ownerDid: owner, title: text, kind: 'capture.records', input, idempotencyKey: sourceId });
      const lease = ledger.claim(60_000, ['capture.records']);
      assert.ok(lease);
      const outcome = await capture.run(
        input,
        {
          lease,
          signal: AbortSignal.timeout(60_000),
          assertActive: () => ledger.assertLease(lease),
          checkpoint: (stage, value) => ledger.checkpoint(lease, stage, value),
        },
        { directRequest: true },
      );
      ledger.complete(lease, outcome.result);
    }

    await save('initial', fixture);
    const read = (path: string) => capture.records(owner, module, path);
    const catalog: Record<string, Row[]> = {};
    for (const path of paths) {
      catalog[path] = (await read(path)).map(row => row.data);
      assert.equal(catalog[path].length, fixture[path].length, path);
      assert.deepEqual(new Set(catalog[path]), new Set(fixture[path]), path);
    }
    const releaseIds = new Set(catalog.release.map(row => row.releaseId));
    const artifactReleases = new Map(catalog.artifact.map(row => [row.artifactId, row.releaseId]));
    for (const row of [...catalog.artifact, ...catalog.benchmark, ...catalog.ranking]) {
      assert.ok(releaseIds.has(row.releaseId));
    }
    for (const row of catalog.runtime) assert.ok(artifactReleases.has(row.artifactId));
    const [left, right] = catalog.benchmark;
    for (const row of catalog.benchmark) assert.equal(artifactReleases.get(row.artifactId), row.releaseId);
    for (const field of ['suite', 'suiteVersion', 'split', 'protocol', 'metric', 'unit', 'direction', 'evaluator']) {
      assert.equal(left[field], right[field], `Only compare equivalent evaluations: ${field}`);
    }
    const winner = Number(left.score) > Number(right.score) ? left : right;
    assert.equal(winner.direction, 'higher');
    assert.equal(winner.releaseId, fixture.release[1].releaseId);
    // The higher score does not necessarily fit a given hardware budget.
    const fits = catalog.runtime.filter(
      row =>
        row.kind === 'measured' &&
        row.deviceCount === 1 &&
        row.contextTokens === 4096 &&
        Number(row.peakDeviceMemoryGiB) <= 6,
    );
    assert.deepEqual(
      fits.map(row => artifactReleases.get(row.artifactId)),
      [fixture.release[0].releaseId],
    );

    const [first, second] = fixture.release;
    assert.equal(first.family, second.family);
    assert.notEqual(first.releaseId, second.releaseId);
    const idBefore = (await read('release')).find(row => row.data.releaseId === first.releaseId)?.id;
    const corrected = { ...first, contextTokens: 16_384 };
    await save('repeat', { release: fixture.release });
    await save('correction', { release: [corrected] });
    const releases = await read('release');
    assert.equal(releases.length, 2);
    assert.deepEqual(releases.find(row => row.id === idBefore)?.data, corrected);
    assert.deepEqual(releases.find(row => row.data.releaseId === second.releaseId)?.data, second);
  } finally {
    ledger.close();
    dwn.close();
    await sessionPool.close();
    await f.close();
  }
});

// The builder must make valid linked samples without reading the owner's data.
async function checkPreview(dir: string, bundle: ProtocolBundle) {
  const store = new MicroAppArtifactStore({
    rootDir: join(dir, 'artifacts'),
  });
  const module = bundle.definition.module;
  const fingerprint = createHash('sha256').update(moduleFingerprintSource(bundle)).digest('hex');
  const paths = reachableAppPaths(bundle, [bundle]);
  const artifact = await store.build({
    manifest: {
      schemaVersion: 1,
      appId: 'app-model-catalog',
      name: 'Models',
      description: 'Compare releases.',
      runtimeVersion: 1,
      bindings: [{ module, fingerprint, paths, permissions: ['read'] }],
      dataSources: [],
    },
    modules: [{ ...bundle, paths: protocolPaths(bundle) }],
    source: { tsx: "import React from 'react'; export default function App(){return <main>Models</main>;}", css: '' },
  });
  const file = artifact.files.find(item => item.path === 'fixtures.json')!;
  const samples = JSON.parse(Buffer.from(file.data, 'base64').toString('utf8'));
  for (const path of captureDescriptors(bundle)) {
    const rows = samples[module + '#' + path.path];
    assert.equal(rows.length, 3);
    for (const row of rows) {
      const result = await validateImportedSchema(path.schema!, bundle.schemas, row.data);
      assert.ok(result.valid, `${path.path}: ${JSON.stringify(result.errors)}`);
    }
  }
  const ids = (path: string, field: string) =>
    samples[module + '#' + path].map((row: { data: Row }) => row.data[field]);
  assert.deepEqual(ids('artifact', 'releaseId'), ids('release', 'releaseId'));
  assert.deepEqual(ids('runtime', 'artifactId'), ids('artifact', 'artifactId'));
}
