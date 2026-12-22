import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { compileModuleDraft, verifyCompiledModule, type ModuleDraft } from '@briand/shared/module-compiler';
import { isStrictlyAdditiveUpgrade } from '@briand/shared/module-upgrade';
import { captureDescriptors, hasSensitiveFields, moduleFingerprintSource } from '@briand/shared/module-directory';
import { reachableAppPaths } from '@briand/shared/personal-apps';
import { protocolPaths } from '@briand/shared/record-schema';
import { BrowserProtocolService } from '@briand/web/browser-protocols';
import { validateImportedSchema } from './schema-validation.js';
import { RESERVED_MODULE_URIS } from '@briand/shared/reserved-modules';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { MicroAppArtifactStore } from './microapp-artifacts.js';
import { WorkerSandboxManager } from './worker-sandbox.js';
import {
  createOpenWeightModelsDraft,
  createTelescopeObservationsDraft,
} from './test-support/module-authoring-fixtures.js';

const openWeightFixture: Record<string, Record<string, unknown>[]> = JSON.parse(
  readFileSync(new URL('../../modules/examples/open-weight-models.fixture.json', import.meta.url), 'utf8'),
);

test('deterministic compiler builds all five open-weight model paths, validates the pilot fixture, and imports through SDK ModulesConfigure', async () => {
  const result = await compileModuleDraft(createOpenWeightModelsDraft());
  assert.equal(result.ok, true, !result.ok ? JSON.stringify(result.diagnostics) : '');
  if (!result.ok) return;
  const { compiled } = result;

  assert.match(compiled.moduleUri, /^https:\/\/briand\.app\/modules\/private\/m[0-9a-f]{24}$/);
  assert.equal(compiled.bundle.definition.published, false);
  assert.equal('publicLookupFields' in (compiled.bundle.capture ?? {}), false, 'model never sets publicLookupFields');
  assert.deepEqual(
    captureDescriptors(compiled.bundle)
      .map(p => p.path)
      .sort(),
    ['artifact', 'benchmark', 'ranking', 'release', 'runtime'],
  );
  assert.deepEqual(reachableAppPaths(compiled.bundle, [compiled.bundle]).sort(), [
    'artifact',
    'benchmark',
    'ranking',
    'release',
    'runtime',
  ]);

  // Verify compiled schemas, generated preview rows, and generated negative examples with Ajv.
  const verified = await verifyCompiledModule(compiled, validateImportedSchema);
  assert.equal(verified.valid, true, JSON.stringify(verified.diagnostics));

  // All 10 synthetic fixture rows from the open-weight-models pilot validate cleanly against the compiled schemas!
  const descriptors = new Map(captureDescriptors(compiled.bundle).map(p => [p.path, p]));
  for (const [path, rows] of Object.entries(openWeightFixture)) {
    const schema = descriptors.get(path)!.schema!;
    for (const row of rows) {
      const check = await validateImportedSchema(schema, compiled.bundle.schemas, row);
      assert.equal(check.valid, true, `${path}: ${JSON.stringify(check.errors)}`);
    }
  }
  // Reject invalid percent score (101%) and runtime entry missing every measurement & capacity.
  const badScore = await validateImportedSchema(descriptors.get('benchmark')!.schema!, compiled.bundle.schemas, {
    ...openWeightFixture.benchmark[0],
    unit: 'percent',
    score: 101,
  });
  assert.equal(badScore.valid, false);
  const emptyRuntime = await validateImportedSchema(descriptors.get('runtime')!.schema!, compiled.bundle.schemas, {
    runId: 'run-empty',
    artifactId: 'art-1',
    kind: 'measured',
    engine: 'llama.cpp',
    engineVersion: 'b5000',
    device: 'Demo GPU',
    deviceCount: 1,
    contextTokens: 4096,
    batchSize: 1,
    source: { kind: 'measurement', uri: 'https://example.org/run', observedAt: '2026-06-01T00:00:00Z' },
  });
  assert.equal(emptyRuntime.valid, false);

  // Dual hashes & diffs: metadata-only edit changes proposalHash but preserves contractHash and opaqueId!
  const metadataEdit = await compileModuleDraft(
    { ...createOpenWeightModelsDraft(), title: 'Open-weight AI catalog' },
    { opaqueId: compiled.opaqueId, previousDraft: compiled.draft },
  );
  assert.equal(metadataEdit.ok, true);
  if (!metadataEdit.ok) return;
  assert.equal(metadataEdit.compiled.moduleUri, compiled.moduleUri);
  assert.equal(metadataEdit.compiled.contractHash, compiled.contractHash);
  assert.notEqual(metadataEdit.compiled.proposalHash, compiled.proposalHash);
  assert.equal(metadataEdit.compiled.diffFromPrevious?.metadataChanged, true);
  assert.equal(metadataEdit.compiled.diffFromPrevious?.contractChanged, false);

  // Real DWN SDK import + MicroApp preview fixture generation without owner rows.
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  try {
    const browser = new BrowserProtocolService({
      getEnbox: async () => (await f.acquire()).enbox,
      authorizeProtocol: bundle => f.approveModule(bundle),
      validateSchema: validateImportedSchema,
    });
    const detail = await browser.import(compiled.bundle);
    assert.equal(detail.authorized, false);
    const stored = await browser.bundle(detail.id);
    assert.deepEqual(
      captureDescriptors(stored)
        .map(p => p.path)
        .sort(),
      ['artifact', 'benchmark', 'ranking', 'release', 'runtime'],
    );
    assert.equal(moduleFingerprintSource(stored), moduleFingerprintSource(compiled.bundle));

    const store = new MicroAppArtifactStore({
      rootDir: join(f.dir, 'artifacts'),
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'sandbox'), useBwrap: false }),
    });
    const artifact = await store.build({
      manifest: {
        schemaVersion: 1,
        appId: 'app-compiled-models',
        name: 'Models',
        description: 'Compare releases.',
        runtimeVersion: 1,
        bindings: [
          {
            module: compiled.moduleUri,
            fingerprint: compiled.contractHash,
            paths: captureDescriptors(compiled.bundle).map(p => p.path),
            permissions: ['read'],
          },
        ],
        dataSources: [],
      },
      modules: [{ ...compiled.bundle, paths: protocolPaths(compiled.bundle) }],
      source: { tsx: "import React from 'react'; export default function App(){return <main>Models</main>;}", css: '' },
    });
    const fixturesFile = artifact.files.find(file => file.path === 'fixtures.json');
    assert.ok(fixturesFile, 'fixtures.json must be emitted');
    const decodedFixtures = JSON.parse(Buffer.from(fixturesFile.data, 'base64').toString('utf8')) as Record<
      string,
      Array<{ data: Record<string, unknown> }>
    >;
    let totalFixtureRows = 0;
    for (const [key, rows] of Object.entries(decodedFixtures)) {
      const pathName = key.split('#')[1];
      const desc = descriptors.get(pathName)!;
      assert.equal(rows.length, 3, `${pathName} should emit 3 demo rows`);
      for (const [idx, row] of rows.entries()) {
        assert.ok(row.data.source, `${pathName}[${idx}] must include required provenance source`);
        const check = await validateImportedSchema(desc.schema!, compiled.bundle.schemas, row.data);
        assert.equal(check.valid, true, `Finding #13: ${pathName}[${idx}] failed Ajv: ${JSON.stringify(check.errors)}`);
        totalFixtureRows += 1;
      }
    }
    assert.equal(totalFixtureRows, 15, 'all 15 compiled preview rows across 5 types must validate');
    // Verify typed cross-table links join across emitted preview rows.
    const releaseIds = new Set(decodedFixtures[`${compiled.moduleUri}#release`].map(r => r.data.releaseId));
    const artifactIds = new Set(decodedFixtures[`${compiled.moduleUri}#artifact`].map(r => r.data.artifactId));
    for (const row of decodedFixtures[`${compiled.moduleUri}#artifact`]) {
      assert.ok(releaseIds.has(row.data.releaseId), 'artifact.releaseId must link to emitted release.releaseId');
    }
    for (const row of decodedFixtures[`${compiled.moduleUri}#runtime`]) {
      assert.ok(artifactIds.has(row.data.artifactId), 'runtime.artifactId must link to emitted artifact.artifactId');
    }
    for (const row of decodedFixtures[`${compiled.moduleUri}#benchmark`]) {
      assert.ok(releaseIds.has(row.data.releaseId), 'benchmark.releaseId must link to emitted release.releaseId');
      if (row.data.artifactId !== undefined) {
        assert.ok(
          artifactIds.has(row.data.artifactId),
          'benchmark.artifactId must link to emitted artifact.artifactId',
        );
      }
    }
  } finally {
    await f.close();
  }
});

test('the exact same compiler handles an unrelated second domain (telescope targets and observation sessions) with zero domain branches', async () => {
  const result = await compileModuleDraft(createTelescopeObservationsDraft());
  assert.equal(result.ok, true, !result.ok ? JSON.stringify(result.diagnostics) : '');
  if (!result.ok) return;
  const { compiled } = result;

  assert.deepEqual(
    captureDescriptors(compiled.bundle).map(p => p.path),
    ['target', 'session'],
  );
  assert.deepEqual(compiled.links, [
    { fromType: 'session', fromField: 'targetId', toType: 'target', toField: 'targetId', array: false },
  ]);
  assert.equal(compiled.previewRows.session.length, 2, 'generates multiple observation preview rows');
  assert.notEqual(compiled.previewRows.session[0].sessionId, compiled.previewRows.session[1].sessionId);

  const verified = await verifyCompiledModule(compiled, validateImportedSchema);
  assert.equal(verified.valid, true, JSON.stringify(verified.diagnostics));

  // Verify schema edit produces an accurate diff and changes contractHash.
  const editedDraft = createTelescopeObservationsDraft();
  const updatedTypes = editedDraft.types.map(t =>
    t.name === 'session'
      ? {
          ...t,
          fields: [
            ...t.fields,
            { name: 'filterName', kind: 'text' as const, maxLength: 64, description: 'Optical filter used' },
          ],
        }
      : t,
  );
  const edited = await compileModuleDraft(
    { ...editedDraft, types: updatedTypes },
    { opaqueId: compiled.opaqueId, previousDraft: compiled.draft },
  );
  assert.equal(edited.ok, true);
  if (!edited.ok) return;
  assert.notEqual(edited.compiled.contractHash, compiled.contractHash);
  assert.equal(edited.compiled.diffFromPrevious?.contractChanged, true);
  assert.deepEqual(edited.compiled.diffFromPrevious?.changedTypes[0]?.addedFields, ['filterName']);

  // Import into a real DWN and confirm sensitive field heuristics still guard records independently of draft hints.
  assert.equal(hasSensitiveFields({ accountNumber: '1234', targetId: 'M31' }, compiled.bundle.capture!), true);
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  try {
    const browser = new BrowserProtocolService({
      getEnbox: async () => (await f.acquire()).enbox,
      authorizeProtocol: bundle => f.approveModule(bundle),
      validateSchema: validateImportedSchema,
    });
    const detail = await browser.import(compiled.bundle);
    assert.equal(detail.label, 'Telescope observations');
    assert.deepEqual(
      captureDescriptors(await browser.bundle(detail.id)).map(p => p.path),
      ['target', 'session'],
    );
  } finally {
    await f.close();
  }
});

test('compiler rejects dangling links, nonexistent/optional identity fields, wrong units, duplicate IDs, forbidden keys, and over-limit drafts', async () => {
  const base = createTelescopeObservationsDraft();

  // 1. Dangling link to missing type.
  const danglingType = await compileModuleDraft({
    ...base,
    types: base.types.map(t =>
      t.name === 'session'
        ? {
            ...t,
            fields: t.fields.map(f =>
              f.name === 'targetId' ? { ...f, references: { type: 'ghost', field: 'targetId' } } : f,
            ),
          }
        : t,
    ),
  });
  assert.equal(danglingType.ok, false);
  assert.ok(!danglingType.ok && danglingType.diagnostics.some(d => /Dangling link/.test(d.message)));

  // 2. Nonexistent identity field and optional identity field.
  const badIdentity = await compileModuleDraft({
    ...base,
    types: base.types.map(t => (t.name === 'target' ? { ...t, identity: ['missingField', 'apparentMagnitude'] } : t)),
  });
  assert.equal(badIdentity.ok, false);
  assert.ok(!badIdentity.ok && badIdentity.diagnostics.some(d => /not declared/.test(d.message)));
  assert.ok(!badIdentity.ok && badIdentity.diagnostics.some(d => /required: true/.test(d.message)));

  // 3. Wrong unit in unit_bounds (not declared in enum).
  const wrongUnit = await compileModuleDraft({
    ...base,
    types: base.types.map(t =>
      t.name === 'session'
        ? {
            ...t,
            rules: [
              {
                kind: 'unit_bounds',
                unitField: 'qualityScale',
                valueField: 'qualityScore',
                cases: [{ unit: 'kelvin', minimum: 0 }],
              },
            ],
          }
        : t,
    ),
  });
  assert.equal(wrongUnit.ok, false);
  assert.ok(!wrongUnit.ok && wrongUnit.diagnostics.some(d => /declared enum/.test(d.message)));

  // 4. Duplicate type name.
  const duplicateType = await compileModuleDraft({
    ...base,
    types: [...base.types, base.types[0]],
  });
  assert.equal(duplicateType.ok, false);
  assert.ok(!duplicateType.ok && duplicateType.diagnostics.some(d => /Duplicate record type/.test(d.message)));

  // 5. Forbidden permissions / publicLookupFields / secret field.
  const forbidden = await compileModuleDraft({
    ...base,
    permissions: ['read', 'write'],
    publicLookupFields: ['targetId'],
    types: base.types.map(t =>
      t.name === 'target'
        ? { ...t, fields: [...t.fields, { name: 'apiKey', kind: 'text', description: 'secret key' }] }
        : t,
    ),
  });
  assert.equal(forbidden.ok, false);
  assert.ok(!forbidden.ok && forbidden.diagnostics.some(d => /permissions/.test(d.message)));
  assert.ok(!forbidden.ok && forbidden.diagnostics.some(d => /publicLookupFields/.test(d.message)));
  assert.ok(!forbidden.ok && forbidden.diagnostics.some(d => /Credential or secret/.test(d.message)));

  // 6. Over-limit draft exceeding the 128 KiB bundle ceiling.
  const hugeFields = Array.from({ length: 40 }, (_, fIdx) => ({
    name: `field${fIdx}`,
    kind: 'enum' as const,
    description: 'D'.repeat(290),
    enum: Array.from({ length: 60 }, (_, eIdx) => `enum_value_${fIdx}_${eIdx}_${'x'.repeat(60)}`),
  }));
  const overLimit = await compileModuleDraft({
    version: 1,
    title: 'Over Limit Test',
    purpose: 'A deliberately oversized module draft to prove browser ceiling enforcement.',
    notFor: 'Production use of any kind.',
    types: Array.from({ length: 6 }, (_, tIdx) => ({
      name: `type${tIdx}`,
      oneRecord: 'One oversized record',
      description: 'Oversized type',
      identityKind: 'entity' as const,
      identity: ['id'],
      updateRule: 'Update by id',
      missingValueRule: 'Omit unknown fields',
      fields: [
        { name: 'id', kind: 'id' as const, required: true, description: 'Stable id' },
        ...hugeFields.slice(0, 39),
      ],
    })),
  });
  assert.equal(overLimit.ok, false);
  assert.ok(!overLimit.ok && overLimit.diagnostics.some(d => /exceeding the 131072-byte/.test(d.message)));
});

test('Finding #13 & #15: no-op recompile is strictly idempotent, maxSizeBytes/unit/reference edits change contractHash & diff, duplicate example IDs fail, and differently-named foreign keys join cleanly in app preview fixtures', async () => {
  const base = createTelescopeObservationsDraft();
  const first = await compileModuleDraft(base);
  assert.equal(first.ok, true);
  if (!first.ok) return;

  // 1. Recompiling the normalized draft under the same opaqueId MUST be strictly idempotent!
  const recompiled = await compileModuleDraft(first.compiled.draft, {
    opaqueId: first.compiled.opaqueId,
    previousDraft: first.compiled.draft,
  });
  assert.equal(recompiled.ok, true);
  if (!recompiled.ok) return;
  assert.equal(
    recompiled.compiled.proposalHash,
    first.compiled.proposalHash,
    'proposalHash must be idempotent on recompile',
  );
  assert.equal(
    recompiled.compiled.contractHash,
    first.compiled.contractHash,
    'contractHash must be idempotent on recompile',
  );
  assert.equal(
    recompiled.compiled.bundle.definition.metadata?.agentGuidance,
    first.compiled.bundle.definition.metadata?.agentGuidance,
    'agentGuidance must NOT expand on recompile',
  );
  assert.equal(recompiled.compiled.diffFromPrevious?.metadataChanged, false);
  assert.equal(recompiled.compiled.diffFromPrevious?.contractChanged, false);

  // 2. maxSizeBytes change -> contractChanged: true AND changes contractHash!
  const sizeEdited = await compileModuleDraft(
    {
      ...first.compiled.draft,
      types: first.compiled.draft.types.map(t => (t.name === 'session' ? { ...t, maxSizeBytes: 8192 } : t)),
    },
    { opaqueId: first.compiled.opaqueId, previousDraft: first.compiled.draft },
  );
  assert.equal(sizeEdited.ok, true);
  if (!sizeEdited.ok) return;
  assert.notEqual(
    sizeEdited.compiled.contractHash,
    first.compiled.contractHash,
    'maxSizeBytes edit must change contractHash',
  );
  assert.equal(
    sizeEdited.compiled.diffFromPrevious?.contractChanged,
    true,
    'maxSizeBytes edit must set contractChanged: true',
  );

  // 3. Removing a typed reference -> contractChanged: true AND changes contractHash!
  const unlinked = await compileModuleDraft(
    {
      ...first.compiled.draft,
      types: first.compiled.draft.types.map(t =>
        t.name === 'session'
          ? { ...t, fields: t.fields.map(f => (f.name === 'targetId' ? { ...f, references: undefined } : f)) }
          : t,
      ),
    },
    { opaqueId: first.compiled.opaqueId, previousDraft: first.compiled.draft },
  );
  assert.equal(unlinked.ok, true);
  if (!unlinked.ok) return;
  assert.notEqual(
    unlinked.compiled.contractHash,
    first.compiled.contractHash,
    'removing a typed reference must change contractHash',
  );
  assert.equal(unlinked.compiled.diffFromPrevious?.contractChanged, true);

  // 4. Unit change -> contractChanged: true AND changes contractHash!
  const unitChanged = await compileModuleDraft(
    {
      ...first.compiled.draft,
      types: first.compiled.draft.types.map(t =>
        t.name === 'session'
          ? { ...t, fields: t.fields.map(f => (f.name === 'exposureSeconds' ? { ...f, unit: 'ms' } : f)) }
          : t,
      ),
    },
    { opaqueId: first.compiled.opaqueId, previousDraft: first.compiled.draft },
  );
  assert.equal(unitChanged.ok, true);
  if (!unitChanged.ok) return;
  assert.notEqual(unitChanged.compiled.contractHash, first.compiled.contractHash);
  assert.equal(unitChanged.compiled.diffFromPrevious?.contractChanged, true);

  // 5. Duplicate identity keys across supplied examples.valid -> rejected!
  const dupExamples = await compileModuleDraft({
    ...base,
    types: base.types.map(t =>
      t.name === 'target'
        ? {
            ...t,
            examples: {
              valid: [
                {
                  targetId: 'M31',
                  name: 'Andromeda A',
                  objectClass: 'galaxy',
                  constellation: 'Andromeda',
                  source: { kind: 'import', uri: 'https://example.org/m31', observedAt: '2026-06-01T00:00:00Z' },
                },
                {
                  targetId: 'M31',
                  name: 'Andromeda B',
                  objectClass: 'galaxy',
                  constellation: 'Andromeda',
                  source: { kind: 'import', uri: 'https://example.org/m31', observedAt: '2026-06-02T00:00:00Z' },
                },
              ],
            },
          }
        : t,
    ),
  });
  assert.equal(dupExamples.ok, false);
  assert.ok(!dupExamples.ok && dupExamples.diagnostics.some(d => /Duplicate identity key/.test(d.message)));

  // 6. Foreign key with DIFFERENT attribute name (`observedObjectKey` -> `target.targetId`) joins cleanly in generated app preview fixtures AND all emitted rows validate with Ajv (including unit_bounds)!
  const renamedFkDraft: ModuleDraft = {
    ...base,
    types: base.types.map(t =>
      t.name === 'session'
        ? {
            ...t,
            fields: t.fields.map(f =>
              f.name === 'targetId'
                ? { ...f, name: 'observedObjectKey', references: { type: 'target', field: 'targetId' } }
                : f,
            ),
          }
        : t,
    ),
  };
  const renamedCompiled = await compileModuleDraft(renamedFkDraft);
  assert.equal(renamedCompiled.ok, true);
  if (!renamedCompiled.ok) return;
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  try {
    const store = new MicroAppArtifactStore({
      rootDir: join(f.dir, 'artifacts-fk'),
      sandbox: new WorkerSandboxManager({ lotsBaseDir: join(f.dir, 'sandbox-fk'), useBwrap: false }),
    });
    const artifact = await store.build({
      manifest: {
        schemaVersion: 1,
        appId: 'app-telescope-fk',
        name: 'Telescope',
        description: 'Inspect targets and sessions.',
        runtimeVersion: 1,
        bindings: [
          {
            module: renamedCompiled.compiled.moduleUri,
            fingerprint: renamedCompiled.compiled.contractHash,
            paths: ['session', 'target'], // intentionally reverse order to verify topological sort!
            permissions: ['read'],
          },
        ],
        dataSources: [],
      },
      modules: [{ ...renamedCompiled.compiled.bundle, paths: protocolPaths(renamedCompiled.compiled.bundle) }],
      source: {
        tsx: "import React from 'react'; export default function App(){return <main>Telescope</main>;}",
        css: '',
      },
    });
    const fx = JSON.parse(
      Buffer.from(artifact.files.find(file => file.path === 'fixtures.json')!.data, 'base64').toString('utf8'),
    ) as Record<string, Array<{ data: Record<string, unknown> }>>;
    const targetRows = fx[`${renamedCompiled.compiled.moduleUri}#target`];
    const sessionRows = fx[`${renamedCompiled.compiled.moduleUri}#session`];
    const targetIds = new Set(targetRows.map(r => r.data.targetId));
    const descs = new Map(captureDescriptors(renamedCompiled.compiled.bundle).map(d => [d.path, d]));
    for (const row of targetRows) {
      const check = await validateImportedSchema(
        descs.get('target')!.schema!,
        renamedCompiled.compiled.bundle.schemas,
        row.data,
      );
      assert.equal(check.valid, true, JSON.stringify(check.errors));
    }
    for (const row of sessionRows) {
      const check = await validateImportedSchema(
        descs.get('session')!.schema!,
        renamedCompiled.compiled.bundle.schemas,
        row.data,
      );
      assert.equal(check.valid, true, `session conditional/FK row failed Ajv: ${JSON.stringify(check.errors)}`);
      assert.ok(
        targetIds.has(row.data.observedObjectKey),
        `differently-named foreign key observedObjectKey=${String(row.data.observedObjectKey)} must join to target.targetId (${[...targetIds].join(', ')})`,
      );
    }

    // Recheck #13 & #15 & #S5: minItems >= 2 array, root require_any_of object shape, type description diff, and forbidden prototype type names!
    const descEdited = await compileModuleDraft(
      {
        ...first.compiled.draft,
        types: first.compiled.draft.types.map(t =>
          t.name === 'target' ? { ...t, description: 'Updated celestial target description.' } : t,
        ),
      },
      { opaqueId: first.compiled.opaqueId, previousDraft: first.compiled.draft },
    );
    assert.equal(descEdited.ok, true);
    if (descEdited.ok) {
      assert.notEqual(descEdited.compiled.contractHash, first.compiled.contractHash);
      assert.equal(
        descEdited.compiled.diffFromPrevious?.contractChanged,
        true,
        'type description edit must set contractChanged: true',
      );
    }

    const protoType = await compileModuleDraft({
      ...base,
      types: [{ ...base.types[0], name: 'constructor' }],
    });
    assert.equal(protoType.ok, false);

    const edgeDraft: ModuleDraft = {
      version: 1,
      title: 'Measurement cards',
      purpose: 'Verify array minItems >= 2 and root require_any_of fixtures.',
      notFor: 'General notes.',
      provenance: 'required',
      types: [
        {
          name: 'reading',
          oneRecord: 'One lab reading with tags and at least one metric',
          description: 'Lab reading record.',
          identityKind: 'observation',
          identity: ['readingId'],
          updateRule: 'Fresh readingId per reading.',
          missingValueRule: 'Omit unmeasured channels.',
          fields: [
            { name: 'readingId', kind: 'id', required: true, description: 'Reading ID' },
            {
              name: 'labels',
              kind: 'string-array',
              required: true,
              minItems: 2,
              maxItems: 5,
              description: 'At least two distinct labels',
            },
            { name: 'channelA', kind: 'number', minimum: 0, description: 'Channel A value' },
            { name: 'channelB', kind: 'number', minimum: 0, description: 'Channel B value' },
          ],
          rules: [{ kind: 'require_any_of', fields: ['channelA', 'channelB'] }],
        },
      ],
    };
    const edgeCompiled = await compileModuleDraft(edgeDraft);
    assert.equal(edgeCompiled.ok, true);
    if (!edgeCompiled.ok) return;
    const edgeArtifact = await store.build({
      manifest: {
        schemaVersion: 1,
        appId: 'app-edge-fixtures',
        name: 'Readings',
        description: 'Readings preview.',
        runtimeVersion: 1,
        bindings: [
          {
            module: edgeCompiled.compiled.moduleUri,
            fingerprint: edgeCompiled.compiled.contractHash,
            paths: ['reading'],
            permissions: ['read'],
          },
        ],
        dataSources: [],
      },
      modules: [{ ...edgeCompiled.compiled.bundle, paths: protocolPaths(edgeCompiled.compiled.bundle) }],
      source: {
        tsx: "import React from 'react'; export default function App(){return <main>Readings</main>;}",
        css: '',
      },
    });
    const edgeFx = JSON.parse(
      Buffer.from(edgeArtifact.files.find(file => file.path === 'fixtures.json')!.data, 'base64').toString('utf8'),
    ) as Record<string, Array<{ data: Record<string, unknown> }>>;
    const readingRows = edgeFx[`${edgeCompiled.compiled.moduleUri}#reading`];
    const readingSchema = captureDescriptors(edgeCompiled.compiled.bundle)[0].schema!;
    assert.equal(readingRows.length, 3);
    for (const row of readingRows) {
      assert.equal(typeof row.data, 'object');
      assert.ok(
        Array.isArray(row.data.labels) && row.data.labels.length >= 2,
        'minItems: 2 array must emit >= 2 items',
      );
      const check = await validateImportedSchema(readingSchema, edgeCompiled.compiled.bundle.schemas, row.data);
      assert.equal(
        check.valid,
        true,
        `root require_any_of + minItems>=2 row failed Ajv: ${JSON.stringify(check.errors)}`,
      );
    }

    // 9. Composite field kinds (money, quantity, record-ref) + personal user-statement provenance (uri optional for user-statement, required for import).
    const espressoDraft: ModuleDraft = {
      version: 1,
      title: 'Espresso dial-in log',
      purpose: 'Track espresso beans, dial-in dose/yield quantities, bag prices, and linked cafe places.',
      notFor: 'General grocery lists or cafe receipts.',
      provenance: 'required',
      types: [
        {
          name: 'shot',
          oneRecord: 'One espresso extraction shot log',
          description: 'Dial-in shot parameters with price, dose quantity, and optional place link.',
          identityKind: 'observation',
          identity: ['shotId'],
          updateRule: 'Create a fresh shotId for each pull.',
          missingValueRule: 'Omit optional cafe link when brewed at home.',
          fields: [
            { name: 'shotId', kind: 'id', required: true, description: 'Shot identifier' },
            { name: 'bean', kind: 'text', required: true, description: 'Roaster and bean name' },
            {
              name: 'dose',
              kind: 'quantity',
              required: true,
              unit: 'g',
              minimum: 1,
              maximum: 40,
              description: 'Dry coffee dose',
            },
            { name: 'bagPrice', kind: 'money', minimum: 0, description: 'Price paid for bag' },
            {
              name: 'roasterPlace',
              kind: 'record-ref',
              targetModule: 'https://enbox.id/modules/places/v1',
              description: 'Optional linked Place record',
            },
          ],
        },
      ],
    };
    const espCompiled = await compileModuleDraft(espressoDraft);
    assert.equal(espCompiled.ok, true, !espCompiled.ok ? JSON.stringify(espCompiled.diagnostics) : '');
    if (!espCompiled.ok) return;
    const espVerified = await verifyCompiledModule(espCompiled.compiled, validateImportedSchema);
    assert.equal(espVerified.valid, true, JSON.stringify(espVerified.diagnostics));
    const shotSchema = captureDescriptors(espCompiled.compiled.bundle)[0].schema!;
    const userStatedValid = await validateImportedSchema(shotSchema, espCompiled.compiled.bundle.schemas, {
      shotId: 'shot-01',
      bean: 'Sey Ethiopia',
      dose: { value: 18, unit: 'g' },
      bagPrice: { amount: 22.5, currency: 'USD' },
      roasterPlace: { recordId: 'place-1', moduleUri: 'https://enbox.id/modules/places/v1', modulePath: 'place' },
      source: { kind: 'user-statement', observedAt: '2026-11-16T08:30:00Z' },
    });
    assert.equal(
      userStatedValid.valid,
      true,
      `user-statement without uri should pass: ${JSON.stringify(userStatedValid.errors)}`,
    );
    const importMissingUri = await validateImportedSchema(shotSchema, espCompiled.compiled.bundle.schemas, {
      shotId: 'shot-02',
      bean: 'Sey Ethiopia',
      dose: { value: 18, unit: 'g' },
      source: { kind: 'import', observedAt: '2026-11-16T08:30:00Z' },
    });
    assert.equal(importMissingUri.valid, false, 'import provenance without uri must still fail schema validation');
    const wrongTargetMod = await validateImportedSchema(shotSchema, espCompiled.compiled.bundle.schemas, {
      shotId: 'shot-03',
      bean: 'Sey Ethiopia',
      dose: { value: 18, unit: 'g' },
      roasterPlace: { recordId: 'x', moduleUri: 'https://enbox.id/modules/tasks/v1', modulePath: 'task' },
      source: { kind: 'user-statement', observedAt: '2026-11-16T08:30:00Z' },
    });
    assert.equal(wrongTargetMod.valid, false, 'record-ref must enforce targetModule const constraint');
    const reservedTargetRejected = await compileModuleDraft({
      ...espressoDraft,
      types: [
        {
          ...espressoDraft.types[0],
          fields: [
            ...espressoDraft.types[0].fields.slice(0, 3),
            {
              name: 'badRef',
              kind: 'record-ref',
              targetModule: RESERVED_MODULE_URIS[0],
              description: 'Bad internal target',
            },
          ],
        },
      ],
    });
    assert.equal(reservedTargetRejected.ok, false, 'record-ref targeting a reserved internal module must be rejected');

    // App preview fixtures for money, quantity, record-ref, and user-statement provenance must all validate with Ajv.
    const espArtifact = await store.build({
      manifest: {
        schemaVersion: 1,
        appId: 'app-espresso-preview',
        name: 'Espresso',
        description: 'Espresso preview.',
        runtimeVersion: 1,
        bindings: [
          {
            module: espCompiled.compiled.moduleUri,
            fingerprint: espCompiled.compiled.contractHash,
            paths: ['shot'],
            permissions: ['read'],
          },
        ],
        dataSources: [],
      },
      modules: [{ ...espCompiled.compiled.bundle, paths: protocolPaths(espCompiled.compiled.bundle) }],
      source: {
        tsx: "import React from 'react'; export default function App(){return <main>Espresso</main>;}",
        css: '',
      },
    });
    const espFx = JSON.parse(
      Buffer.from(espArtifact.files.find(file => file.path === 'fixtures.json')!.data, 'base64').toString('utf8'),
    ) as Record<string, Array<{ data: Record<string, unknown> }>>;
    const shotRows = espFx[`${espCompiled.compiled.moduleUri}#shot`];
    assert.equal(shotRows.length, 3);
    for (const row of shotRows) {
      const check = await validateImportedSchema(shotSchema, espCompiled.compiled.bundle.schemas, row.data);
      assert.equal(check.valid, true, `composite field app fixture failed Ajv: ${JSON.stringify(check.errors)}`);
    }
  } finally {
    await f.close();
  }
});

test('Step 4 (Topic 6B): strictly additive upgrades succeed in place on versionless URIs while breaking changes are rejected for in-place upgrade', async () => {
  const baseDraft = createTelescopeObservationsDraft();
  const baseRes = await compileModuleDraft(baseDraft);
  assert.equal(baseRes.ok, true);
  if (!baseRes.ok) return;
  assert.match(baseRes.compiled.moduleUri, /^https:\/\/briand\.app\/modules\/private\/m[0-9a-f]{24}$/);

  // 1. Adding an optional field + expanding an enum on the same URI is strictly additive.
  const additiveDraft: ModuleDraft = {
    ...baseDraft,
    types: baseDraft.types.map(t =>
      t.name === 'session'
        ? {
            ...t,
            fields: [
              ...t.fields,
              {
                name: 'bortleScale',
                kind: 'integer',
                minimum: 1,
                maximum: 9,
                description: 'Sky darkness Bortle class',
              },
            ],
          }
        : t,
    ),
  };
  const additiveRes = await compileModuleDraft(additiveDraft, {
    opaqueId: baseRes.compiled.opaqueId,
    moduleUriOverride: baseRes.compiled.moduleUri,
  });
  assert.equal(additiveRes.ok, true);
  if (!additiveRes.ok) return;
  const additiveCheck = isStrictlyAdditiveUpgrade(baseRes.compiled.bundle, additiveRes.compiled.bundle);
  assert.equal(additiveCheck.additive, true, JSON.stringify(additiveCheck.reasons));
  assert.notEqual(additiveRes.compiled.contractHash, baseRes.compiled.contractHash);

  // 2. Adding a NEW REQUIRED field on an existing type is breaking (not additive).
  const reqBreakingDraft: ModuleDraft = {
    ...baseDraft,
    types: baseDraft.types.map(t =>
      t.name === 'session'
        ? {
            ...t,
            fields: [
              ...t.fields,
              {
                name: 'observatoryCode',
                kind: 'text',
                required: true,
                maxLength: 32,
                description: 'Mandatory observatory code',
              },
            ],
          }
        : t,
    ),
  };
  const reqBreakingRes = await compileModuleDraft(reqBreakingDraft, {
    opaqueId: baseRes.compiled.opaqueId,
    moduleUriOverride: baseRes.compiled.moduleUri,
  });
  assert.equal(reqBreakingRes.ok, true);
  if (!reqBreakingRes.ok) return;
  const reqBreakingCheck = isStrictlyAdditiveUpgrade(baseRes.compiled.bundle, reqBreakingRes.compiled.bundle);
  assert.equal(reqBreakingCheck.additive, false);
  assert.ok(reqBreakingCheck.reasons.some(r => /required/i.test(r)));

  // 3. Removing an existing field is breaking.
  const rmBreakingDraft: ModuleDraft = {
    ...baseDraft,
    types: baseDraft.types.map(t =>
      t.name === 'target' ? { ...t, fields: t.fields.filter(f => f.name !== 'apparentMagnitude') } : t,
    ),
  };
  const rmBreakingRes = await compileModuleDraft(rmBreakingDraft, {
    opaqueId: baseRes.compiled.opaqueId,
    moduleUriOverride: baseRes.compiled.moduleUri,
  });
  assert.equal(rmBreakingRes.ok, true);
  if (!rmBreakingRes.ok) return;
  const rmBreakingCheck = isStrictlyAdditiveUpgrade(baseRes.compiled.bundle, rmBreakingRes.compiled.bundle);
  assert.equal(rmBreakingCheck.additive, false);
  assert.ok(rmBreakingCheck.reasons.some(r => /Removed property/i.test(r)));

  // 4. BrowserProtocolService.import enforces 409 without allowAdditiveUpgrade, allows additive upgrade when set, and rejects breaking upgrade even when set.
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  try {
    const browser = new BrowserProtocolService({
      getEnbox: async () => (await f.acquire()).enbox,
      authorizeProtocol: bundle => f.approveModule(bundle),
      validateSchema: validateImportedSchema,
    });
    await browser.import(baseRes.compiled.bundle);
    await assert.rejects(() => browser.import(additiveRes.compiled.bundle), /versioned URI/);
    await browser.import({ ...additiveRes.compiled.bundle, allowAdditiveUpgrade: true });
    const stored = await browser.bundle(baseRes.compiled.moduleUri);
    assert.equal(moduleFingerprintSource(stored), moduleFingerprintSource(additiveRes.compiled.bundle));
    await assert.rejects(
      () => browser.import({ ...reqBreakingRes.compiled.bundle, allowAdditiveUpgrade: true }),
      /Breaking schema changes cannot upgrade in place/,
    );
  } finally {
    await f.close();
  }
});
