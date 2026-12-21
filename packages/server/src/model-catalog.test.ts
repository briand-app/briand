import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { sealDelegatedSessionForMachine } from '@briand/shared/capability-contract';
import { captureDescriptors, moduleFingerprintSource, rankModules } from '@briand/shared/module-directory';
import { reachableAppPaths } from '@briand/shared/personal-apps';
import { BriandProtocol } from '@briand/shared/protocol';
import { BACKGROUND_CONTEXT_ID } from '@briand/shared/workspace-protocol';
import { protocolPaths, type ProtocolBundle } from '@briand/shared/record-schema';
import { BrowserProtocolService } from '@briand/web/browser-protocols';
import { BackgroundJobLedger } from './background-jobs.js';
import { CaptureService } from './capture-service.js';
import { validateImportedSchema } from './schema-validation.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { MicroAppArtifactStore } from './microapp-artifacts.js';
import { WorkerSandboxManager } from './worker-sandbox.js';
import { WorkerMachineRuntime } from './worker-machine-runtime.js';

const example = (file: string) =>
  JSON.parse(readFileSync(new URL(`../../modules/examples/${file}`, import.meta.url), 'utf8'));
const definition: Parameters<BrowserProtocolService['import']>[0] = example('open-weight-models.json');
type Row = Record<string, unknown>;
const fixture: Record<string, Row[]> = example('open-weight-models.fixture.json');

test('a private model catalog survives import, delegated capture, comparison and a correction by release ID', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const runtime = new WorkerMachineRuntime({
    ownerDid: owner,
    machineId: 'models-machine',
    dataDir: join(f.dir, 'models-worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'jobs.sqlite'),
    secret: 'local-model-catalog-test-secret-0123456789',
  });
  try {
    const browser = new BrowserProtocolService({
      getEnbox: async () => (await f.acquire()).enbox,
      authorizeProtocol: bundle => f.approveModule(bundle),
      validateSchema: validateImportedSchema,
    });
    const detail = await browser.import(definition);
    assert.equal(detail.authorized, false, 'Importing a definition does not grant access');
    assert.equal((await browser.import(definition)).id, detail.id);
    const bundle = await browser.bundle(detail.id);
    const module = detail.protocol;
    const paths = Object.keys(fixture).sort();
    assert.deepEqual(
      captureDescriptors(bundle)
        .map(p => p.path)
        .sort(),
      paths,
    );
    assert.deepEqual(reachableAppPaths(bundle, [bundle]).sort(), paths);
    const badScore = await browser.prepare(bundle.id, {
      path: 'benchmark',
      data: { ...fixture.benchmark[0], unit: 'percent', score: 101 },
    });
    assert.equal(badScore.valid, false);
    assert.ok(badScore.issues.some(issue => issue.path === '/data/score'));

    await checkPreview(f.dir, bundle);
    await browser.authorize(detail.id);
    // Like the browser, include the private definition in the sealed request. It isn't in the worker's static directory.
    const moduleRequests = [BriandProtocol.definition, bundle.definition].map(module => ({
      module,
      permissions: ['read', 'write'],
    }));
    const session = {
      ownerDid: owner,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 1,
      machineId: runtime.machineId,
    };
    const envelope = await sealDelegatedSessionForMachine({
      ...session,
      machinePublicKeyJwk: (await runtime.getPublicKeys()).enclavePublicKeyJwk,
      sessionPayload: { ...f.sessionPayload, moduleRequests },
    });
    await runtime.storeDelegatedReadSession({ ...session, allowedProtocols: f.allowedModules, envelope });
    const capture = new CaptureService({
      data: (_owner, op, context) => runtime.executeBackgroundData(op, context?.lease.expiresAt ?? Date.now() + 30_000),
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
    await runtime.close();
    await f.close();
  }
});

// The builder must make valid linked samples without reading the owner's data.
async function checkPreview(dir: string, bundle: ProtocolBundle) {
  const store = new MicroAppArtifactStore({
    rootDir: join(dir, 'artifacts'),
    sandbox: new WorkerSandboxManager({ lotsBaseDir: join(dir, 'sandbox'), useBwrap: false }),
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
