import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { decideModuleFit, findModuleOverlaps, type ModuleOverlapDraft } from '@briand/shared/module-decision';
import { moduleDirectory } from '@briand/shared/module-directory';
import type { ProtocolBundle } from '@briand/shared/record-schema';

const openWeightBundle: ProtocolBundle = {
  id: 'custom_open_weight',
  label: 'Open-weight models',
  description:
    'Compare LLM and multimodal AI releases, features, open weights, quantization, benchmarks, hardware requirements and leaderboard snapshots.',
  source: 'imported',
  ...JSON.parse(readFileSync(new URL('../../modules/examples/open-weight-models.json', import.meta.url), 'utf8')),
};

test('decideModuleFit reuses previously imported private catalog, routes URLs to Bookmarks, composes itinerary views, and surfaces setup work', () => {
  // 1. Previously imported open-weight model catalog is reused instead of proposing a duplicate.
  const reused = decideModuleFit(
    {
      query: 'Track open-weight LLM releases, quantized artifacts, benchmarks, and hardware memory runs',
      persistence: 'track',
      repeatedObservations: true,
      requireProvenance: true,
      requiredUnits: ['GiB', 'percent', 'tokens'],
    },
    {
      imported: [openWeightBundle],
      authorizedModules: [openWeightBundle.definition.module],
    },
  );
  assert.equal(reused.outcome, 'reuse');
  assert.equal(reused.selectedModules?.[0]?.module, openWeightBundle.definition.module);
  assert.equal(reused.selectedModules?.[0]?.setupRequired, undefined);

  // 2. Plain URL request routes to Bookmarks (and reports missing grant as setup work, never proposing a new module).
  const bookmark = decideModuleFit(
    {
      query: 'Save this link https://arxiv.org/abs/2501.00001 to read later',
      persistence: 'save',
    },
    {
      authorizedModules: ['https://enbox.id/modules/tasks/v1'],
    },
  );
  assert.equal(bookmark.outcome, 'reuse');
  assert.equal(bookmark.selectedModules?.[0]?.label, 'Bookmarks');
  assert.equal(bookmark.selectedModules?.[0]?.setupRequired?.missingGrant, true);

  // 3. Itinerary across Events, Trips, and Reservations composes a view rather than creating a new collection.
  const itinerary = decideModuleFit({
    query: 'Give me a combined travel itinerary view across my trips, hotel reservations, and scheduled events',
  });
  assert.equal(itinerary.outcome, 'view');
  const viewLabels = itinerary.selectedModules?.map(item => item.label) ?? [];
  assert.ok(viewLabels.includes('Trips'));
  assert.ok(viewLabels.includes('Events'));
  assert.ok(viewLabels.includes('Reservations'));

  // 4. Child collection with missing parent and grant is treated as setup work under reuse.
  const device = decideModuleFit(
    {
      query: 'Save device configuration for my laptop under Devices',
      persistence: 'save',
    },
    {
      authorizedModules: ['https://enbox.id/modules/tasks/v1'],
    },
  );
  assert.equal(device.outcome, 'reuse');
  assert.equal(device.selectedModules?.[0]?.label, 'Devices');
  assert.equal(device.selectedModules?.[0]?.setupRequired?.missingGrant, true);
  assert.equal(device.selectedModules?.[0]?.setupRequired?.parentRequired?.label, 'Belongings');
});

test('decideModuleFit proposes exactly once for a real schema gap and blocks proposals from temporary questions, zero results, and passive channels', () => {
  // 1. Original open-weight model tracking request with no prior import proposes a new private collection.
  const proposed = decideModuleFit({
    query:
      'Create a private catalog to track open-weight AI models, quantized artifacts, benchmark scores, and GPU memory runs over time',
    persistence: 'track',
    explicitNewCollection: true,
    unitOfRecord: 'publisher checkpoint at an immutable revision',
    repeatedObservations: true,
    requireProvenance: true,
    requiredUnits: ['GiB', 'percent', 'tokens'],
    relationships: ['artifact -> release', 'runtime -> artifact', 'benchmark -> release'],
  });
  assert.equal(proposed.outcome, 'propose');
  assert.ok((proposed.alternatives?.length ?? 0) > 0, 'returns nearest alternatives and lost information');
  assert.ok(proposed.alternatives!.some(alt => alt.label === 'Bookmarks'));
  assert.ok(proposed.alternatives!.every(alt => alt.lostInformation.length > 0));

  // 2. Ambiguous "keep this paper and compare results" asks one clarifying question first.
  const clarify = decideModuleFit({
    query: 'Keep this paper https://example.org/paper and compare its benchmark results',
    repeatedObservations: true,
    requireProvenance: true,
  });
  assert.equal(clarify.outcome, 'clarify');
  assert.ok(clarify.clarifyingQuestion);
  assert.ok((clarify.alternatives?.length ?? 0) > 0);

  // 3. Temporary / general questions stop before persistence.
  for (const question of [
    'How do budgets work?',
    'What is the difference between a bill and an expense?',
    'Compare open-weight models right now just to answer my question',
  ]) {
    const res = decideModuleFit({
      query: question,
      ...(question.includes('right now') ? { persistence: 'temporary' } : {}),
    });
    assert.equal(res.outcome, 'answer_only', question);
  }

  // 4. Automatic capture, background suggestions, and retrieved text can NEVER propose a new module.
  for (const channel of ['automatic', 'suggestion', 'retrieved_text'] as const) {
    const res = decideModuleFit({
      query: 'Create a private catalog of open-weight LLM checkpoints and benchmarks',
      persistence: 'create_collection',
      explicitNewCollection: true,
      sourceChannel: channel,
      repeatedObservations: true,
    });
    assert.notEqual(res.outcome, 'propose', `${channel} must never propose a module`);
  }

  // 5. Zero-result unstructured query alone never produces a proposal.
  const zeroResult = decideModuleFit({
    query: 'zqxjkvp random blurb',
  });
  assert.equal(zeroResult.outcome, 'clarify');

  // 6. Mixed intent ("dinner plan and grocery item") reuses both existing collections.
  const mixed = decideModuleFit({
    query: 'Add lentil soup to my meal plan and add red lentils to groceries',
    persistence: 'save',
  });
  assert.equal(mixed.outcome, 'reuse');
  assert.ok((mixed.selectedModules?.length ?? 0) >= 1);
  assert.ok(mixed.selectedModules!.some(item => item.label === 'Meal Plans' || item.label === 'Groceries'));
});

test('findModuleOverlaps detects renamed private imports and pending drafts by paths, identity keys, and domain structure', () => {
  const dir = moduleDirectory([openWeightBundle]);
  const pendingDraft: ModuleOverlapDraft = {
    proposalId: 'prop-existing-1',
    title: 'Local Telescope Log',
    purpose: 'Track deep-sky targets and telescope observation sessions with seeing and exposure time',
    paths: [
      {
        name: 'target',
        oneRecord: 'One celestial target catalog entry',
        identity: ['catalogId'],
        fields: ['catalogId', 'name', 'constellation', 'magnitude'],
        units: ['mag'],
      },
      {
        name: 'session',
        oneRecord: 'One dated telescope observation session',
        identity: ['sessionId'],
        fields: ['sessionId', 'catalogId', 'exposureSeconds', 'seeingArcsec'],
        units: ['seconds', 'arcsec'],
      },
    ],
  };

  // Renamed duplicate of Open-weight models still matches by paths + identity keys + fields!
  const modelOverlap = findModuleOverlaps(
    {
      title: 'My AI Checkpoint Tracker',
      purpose: 'Track published open-weight model checkpoints and hardware measurements',
      paths: [
        { name: 'release', identity: ['releaseId'], fields: ['releaseId', 'publisher', 'name', 'revision'] },
        { name: 'artifact', identity: ['artifactId'], fields: ['artifactId', 'releaseId', 'format', 'precision'] },
        { name: 'benchmark', identity: ['resultId'], fields: ['resultId', 'releaseId', 'suite', 'score'] },
      ],
    },
    dir,
    [pendingDraft],
  );
  assert.ok(
    modelOverlap.some(
      match => match.source === 'imported' && match.strong && match.module === openWeightBundle.definition.module,
    ),
  );

  // Pending draft overlap surfaces before issuing a second proposal ID.
  const draftOverlap = findModuleOverlaps(
    {
      title: 'Stargazing Targets & Sessions',
      purpose: 'Track deep-sky telescope targets and observation sessions',
      paths: [
        { name: 'target', identity: ['catalogId'], fields: ['catalogId', 'name', 'magnitude'] },
        { name: 'session', identity: ['sessionId'], fields: ['sessionId', 'catalogId', 'exposureSeconds'] },
      ],
    },
    dir,
    [pendingDraft],
  );
  assert.ok(draftOverlap.some(match => match.source === 'draft' && match.id === 'prop-existing-1' && match.strong));

  // decideModuleFit returns clarify when an active draft overlaps.
  const blockedByDraft = decideModuleFit(
    {
      query: 'Create a telescope target and observation session catalog',
      persistence: 'create_collection',
      explicitNewCollection: true,
      requiredFields: ['catalogId', 'sessionId', 'exposureSeconds', 'seeingArcsec'],
      identityHints: ['catalogId', 'sessionId'],
      repeatedObservations: true,
    },
    { directory: dir, existingDrafts: [pendingDraft] },
  );
  assert.equal(blockedByDraft.outcome, 'clarify');
  assert.ok(blockedByDraft.overlappingModules?.some(m => m.id === 'prop-existing-1'));
});

test('Finding #9: explicit no-save negation returns answer_only, literal catalog/catalogue prompts propose, and unrelated imports sharing generic id are NOT strong overlaps', () => {
  // 1. Explicit no-save negation must NEVER propose a collection.
  const noSave = decideModuleFit({
    query: 'Compare the benchmark scores of these open-weight models, no need to save anything.',
  });
  assert.equal(noSave.outcome, 'answer_only');

  const noCreate = decideModuleFit({
    query: "Compare these open-weight benchmarks, don't create a new collection.",
  });
  assert.equal(noCreate.outcome, 'answer_only');

  // 2. Literal catalog / catalogue prompts propose instead of falsely reusing Devices or returning answer_only.
  for (const prompt of [
    'Catalog published open-weight models by benchmark and hardware requirements.',
    'Catalogue open-weight models by hardware requirements and benchmarks.',
  ]) {
    const res = decideModuleFit({ query: prompt });
    assert.equal(res.outcome, 'propose', `expected propose for: ${prompt} (got ${res.outcome}: ${res.reason})`);
  }

  // 3. Unrelated imported private collection ("Local parks") sharing only generic `id` field must NOT match "Film screenings".
  const localParksBundle: ProtocolBundle = {
    id: 'custom_local_parks',
    label: 'Local parks',
    description: 'Track neighborhood parks, acreage, and walking trails.',
    source: 'imported',
    capture: {
      keywords: ['park', 'trails', 'acres'],
      identityFields: { park: ['id'] },
    },
    definition: {
      module: 'https://briand.app/modules/private/mlocalparks000000000001/v1',
      published: false,
      metadata: { title: 'Local parks', description: 'Track neighborhood parks, acreage, and walking trails.' },
      types: {
        park: {
          schema: 'https://briand.app/modules/private/mlocalparks000000000001/v1/schemas/park',
          dataFormats: ['application/json'],
          encryptionRequired: true,
        },
      },
      structure: { park: {} },
    },
    schemas: {
      'https://briand.app/modules/private/mlocalparks000000000001/v1/schemas/park': {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          acres: { type: 'number' },
          district: { type: 'string' },
        },
        required: ['id', 'name'],
      },
    },
  };
  const dir = moduleDirectory([localParksBundle]);
  const filmOverlaps = findModuleOverlaps(
    {
      title: 'Film screenings',
      purpose: 'Track independent cinema screenings, directors, and auditoriums.',
      query: 'Create a private Film screenings collection to track cinema showtimes.',
      paths: [
        {
          name: 'screening',
          oneRecord: 'One cinema screening showtime',
          identity: ['id'],
          fields: ['id', 'title', 'cinema', 'director', 'screenFormat'],
        },
      ],
    },
    dir,
  );
  assert.ok(
    !filmOverlaps.some(m => m.module === localParksBundle.definition.module && m.strong),
    `unrelated Local parks must NOT be a strong overlap for Film screenings: ${JSON.stringify(filmOverlaps)}`,
  );

  // 4. Generalized structured-gap recognition works beyond benchmark/telescope pilot domains (e.g. espresso dial-in tracker).
  const espressoDecision = decideModuleFit({
    query: 'Create a private espresso dial-in tracker with measurements, grind size, dose, yield, and ratings.',
  });
  assert.equal(
    espressoDecision.outcome,
    'propose',
    `expected propose for general structured collection, got ${espressoDecision.outcome}: ${espressoDecision.reason}`,
  );
});
