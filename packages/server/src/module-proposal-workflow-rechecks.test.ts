import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { moduleFingerprintSource } from '@briand/shared/module-directory';
import { jobModuleProposal } from '@briand/shared/module-proposal';
import { BriandProtocol } from '@briand/shared/protocol';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { BrowserProtocolService } from '@briand/web/browser-protocols';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import { createBackgroundRouter } from './background-routes.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { OpenRouterClient, sanitizeToolResultForTrace } from './inference.js';
import { validateImportedSchema } from './schema-validation.js';
import { currentUsageScope } from './usage-meter.js';
import {
  createOpenWeightModelsDraft,
  createTelescopeObservationsDraft,
} from './test-support/module-authoring-fixtures.js';
import {
  createStubInference,
  createWorkspaceTestEnv,
  inferenceResult,
  until,
} from './test-support/background-workspace-harness.js';

const openWeightFixture: Record<string, Record<string, unknown>[]> = JSON.parse(
  readFileSync(new URL('../../modules/examples/open-weight-models.fixture.json', import.meta.url), 'utf8'),
);

const reply = (content: string) => inferenceResult(content, { model: 'scripted' });

test('Finding #9: assistant.turn accepts literal catalog/catalogue prompts, refuses no-save/view/missing-grant built-ins, allows unrelated private imports sharing generic id, hard-caps at 1 repair, and sends nested module_propose schema', async () => {
  let capturedSchema: Record<string, unknown> | undefined;
  const resultsByTurn: Record<string, unknown> = {};
  const alt = [
    {
      module: 'https://enbox.id/modules/bookmarks/v1',
      label: 'Bookmarks',
      whyInsufficient: 'Links only.',
      lostInformation: ['structured fields'],
    },
  ];

  const filmDraft = {
    version: 1 as const,
    title: 'Film screenings',
    purpose: 'Track independent cinema screenings, directors, and auditoriums.',
    notFor: 'Local parks or generic reminders.',
    provenance: 'required' as const,
    types: [
      {
        name: 'screening',
        oneRecord: 'One cinema screening showtime',
        description: 'Independent theater film screening.',
        identityKind: 'observation' as const,
        identity: ['id'],
        updateRule: 'Use a new id per showtime.',
        missingValueRule: 'Omit optional director when unannounced.',
        fields: [
          { name: 'id', kind: 'id' as const, required: true, description: 'Screening ID' },
          { name: 'title', kind: 'text' as const, required: true, description: 'Film title' },
          { name: 'cinema', kind: 'text' as const, required: true, description: 'Theater venue' },
          {
            name: 'screenFormat',
            kind: 'enum' as const,
            required: true,
            enum: ['35mm', 'DCP', '70mm'],
            description: 'Projection format',
          },
        ],
      },
    ],
  };

  const inference = createStubInference({
    model: 'scripted',
    run: async input => {
      const proposeTool = input.tools?.find(t => t.definition.function.name === 'module_propose');
      assert.ok(proposeTool, 'module_propose must be attached when moduleAuthoring is enabled');
      if (!capturedSchema) capturedSchema = proposeTool.definition.function.parameters as Record<string, unknown>;
      const userText = input.messages.at(-1)?.content ?? '';

      if (userText.startsWith('Catalog published') || userText.startsWith('Catalogue open-weight')) {
        const res = await proposeTool.execute(
          {
            draft: createOpenWeightModelsDraft(),
            whyExistingFallShort: 'Bookmarks cannot preserve structured benchmarks or hardware requirements.',
            alternatives: alt,
          },
          { signal: new AbortController().signal, callId: 'catalog-call' },
        );
        resultsByTurn[userText] = res.result;
        return reply('Proposed open-weight models.');
      }
      if (userText.includes('no need to save anything')) {
        const res = await proposeTool.execute(
          {
            draft: createOpenWeightModelsDraft(),
            whyExistingFallShort: 'Testing refusal.',
            alternatives: alt,
          },
          { signal: new AbortController().signal, callId: 'nosave-call' },
        );
        resultsByTurn.noSave = res.result;
        return reply('Answered without saving.');
      }
      if (userText.includes('https://arxiv.org/abs/2501.00001')) {
        const res = await proposeTool.execute(
          {
            draft: createOpenWeightModelsDraft(),
            whyExistingFallShort: 'Testing missing grant built-in.',
            alternatives: alt,
          },
          { signal: new AbortController().signal, callId: 'bookmark-call' },
        );
        resultsByTurn.missingGrant = res.result;
        return reply('Reused Bookmarks.');
      }
      if (userText.includes('combined travel itinerary view')) {
        const res = await proposeTool.execute(
          {
            draft: createOpenWeightModelsDraft(),
            whyExistingFallShort: 'Testing view.',
            alternatives: alt,
          },
          { signal: new AbortController().signal, callId: 'view-call' },
        );
        resultsByTurn.view = res.result;
        return reply('Composed view.');
      }
      if (userText.includes('Film screenings')) {
        const res = await proposeTool.execute(
          {
            draft: filmDraft,
            whyExistingFallShort: 'No built-in collection tracks cinema projection formats and auditoriums.',
            alternatives: alt,
          },
          { signal: new AbortController().signal, callId: 'film-call' },
        );
        resultsByTurn.film = res.result;
        return reply('Proposed Film screenings.');
      }
      if (userText.includes('THIRD_REPAIR_BLOCK')) {
        const broken = { version: 1, title: 'Broken', purpose: 'Short', notFor: 'Short', types: [] };
        const r1 = await proposeTool.execute(
          { draft: broken, whyExistingFallShort: 'Broken test 1.', alternatives: alt },
          { signal: new AbortController().signal, callId: 'rep-1' },
        );
        const r2 = await proposeTool.execute(
          { draft: broken, whyExistingFallShort: 'Broken test 2.', alternatives: alt },
          { signal: new AbortController().signal, callId: 'rep-2' },
        );
        // 3rd call sends a VALID draft, but MUST still be hard-blocked with draft_failed!
        const r3 = await proposeTool.execute(
          {
            draft: createTelescopeObservationsDraft(),
            whyExistingFallShort: 'Third try after cap.',
            alternatives: alt,
          },
          { signal: new AbortController().signal, callId: 'rep-3' },
        );
        resultsByTurn.repairs = [r1.result, r2.result, r3.result];
        return reply('Presented findings plainly.');
      }
      return reply('Done.');
    },
  });

  const env = await createWorkspaceTestEnv({
    prefix: 'finding9',
    startWithoutStock: true,
    dwnMode: 'worker-runtime',
    autoSeal: false,
    pollMs: 15,
    inference,
    workspace: { moduleAuthoring: 'enabled' },
  });
  const { f, owner, ledger, workspace, sealSession } = env;

  try {
    await sealSession([], ['read', 'write'], { includeModuleRequests: true });
    workspace.start();

    // 1. Literal "Catalog published open-weight models by benchmark and hardware requirements." succeeds!
    const q1 = 'Catalog published open-weight models by benchmark and hardware requirements.';
    const j1 = workspace.submit(owner, 'assistant.turn', { text: q1, conversationKey: 'f9-conv-catalog-1' }, 'f9-j1');
    await until(() => ledger.get(owner, j1.id).status === 'waiting_review', 'literal Catalog turn waits for review');
    assert.equal((resultsByTurn[q1] as Record<string, unknown>).status, 'waiting_review');
    // Cancel j1 so it doesn't overlap j2 as an active draft!
    const p1 = jobModuleProposal(ledger.get(owner, j1.id))!;
    const c1 = await workspace.decideModuleProposal(owner, j1.id, {
      proposalId: p1.proposalId,
      revision: p1.revision,
      proposalHash: p1.proposalHash,
      contractHash: p1.contractHash,
      action: 'cancel',
    });
    assert.equal(c1.status, 'cancelled');

    // Verify serialized provider tool schema carries bounded nested structure (not bare draft: object).
    const props = (capturedSchema as { properties?: Record<string, any> })?.properties;
    assert.ok(
      props?.draft?.properties?.types?.items?.properties?.identity,
      'serialized tool schema includes nested types[].identity',
    );
    assert.ok(
      props?.draft?.properties?.types?.items?.properties?.fields?.items?.properties?.kind?.enum?.includes('id-array'),
    );
    assert.ok(
      props?.draft?.properties?.types?.items?.properties?.fields?.items?.properties?.references?.properties
        ?.targetType === undefined,
    );
    assert.ok(
      props?.draft?.properties?.types?.items?.properties?.fields?.items?.properties?.references?.properties?.type,
    );
    assert.match(String(props?.stagedRows?.description ?? ''), /observedAt/);

    // 2. Literal "Catalogue open-weight models by hardware requirements and benchmarks." succeeds!
    const q2 = 'Catalogue open-weight models by hardware requirements and benchmarks.';
    const j2 = workspace.submit(owner, 'assistant.turn', { text: q2, conversationKey: 'f9-conv-catalogue-2' }, 'f9-j2');
    await until(() => ledger.get(owner, j2.id).status === 'waiting_review', 'literal Catalogue turn waits for review');
    assert.equal((resultsByTurn[q2] as Record<string, unknown>).status, 'waiting_review');
    const p2 = jobModuleProposal(ledger.get(owner, j2.id))!;
    const c2 = await workspace.decideModuleProposal(owner, j2.id, {
      proposalId: p2.proposalId,
      revision: p2.revision,
      proposalHash: p2.proposalHash,
      contractHash: p2.contractHash,
      action: 'cancel',
    });
    assert.equal(c2.status, 'cancelled');

    // 3. Explicit no-save negation -> not_requested!
    const j3 = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Compare the benchmark scores of these open-weight models, no need to save anything.',
        conversationKey: 'f9-conv-nosave-3',
      },
      'f9-j3',
    );
    await until(() => ledger.get(owner, j3.id).status === 'succeeded', 'no-save finishes');
    assert.equal((resultsByTurn.noSave as Record<string, unknown>).status, 'not_requested');

    // 4. Built-in collection with missing grant (Bookmarks) -> reuse_existing with setupRequired!
    const j4 = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Save this link https://arxiv.org/abs/2501.00001 to read later',
        conversationKey: 'f9-conv-grant-04',
      },
      'f9-j4',
    );
    await until(() => ledger.get(owner, j4.id).status === 'succeeded', 'missing-grant finishes');
    const mg = resultsByTurn.missingGrant as Record<string, any>;
    assert.equal(mg.status, 'reuse_existing');
    assert.equal(mg.label, 'Bookmarks');
    assert.equal(mg.setupRequired?.missingGrant, true);

    // 5. Multi-collection itinerary view -> use_view!
    const j5 = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Give me a combined travel itinerary view across my trips, hotel reservations, and scheduled events',
        conversationKey: 'f9-conv-view-005',
      },
      'f9-j5',
    );
    await until(() => ledger.get(owner, j5.id).status === 'succeeded', 'view finishes');
    const vw = resultsByTurn.view as Record<string, any>;
    assert.equal(vw.status, 'use_view');
    assert.ok(vw.modules.some((m: { label: string }) => m.label === 'Trips'));

    // 6. Unrelated imported "Local parks" with generic `id` must NOT force reuse when proposing "Film screenings"!
    const browser = new BrowserProtocolService({
      getEnbox: async () => (await f.acquire()).enbox,
      authorizeProtocol: bundle => f.approveModule(bundle),
      validateSchema: validateImportedSchema,
    });
    const localParksDraft = {
      version: 1 as const,
      title: 'Local parks',
      purpose: 'Track neighborhood parks, acreage, and walking trails.',
      notFor: 'Cinema screenings.',
      provenance: 'required' as const,
      types: [
        {
          name: 'park',
          oneRecord: 'One neighborhood park',
          description: 'Public park record.',
          identityKind: 'entity' as const,
          identity: ['id'],
          updateRule: 'Update by id.',
          missingValueRule: 'Omit optional acreage.',
          fields: [
            { name: 'id', kind: 'id' as const, required: true, description: 'Park ID' },
            { name: 'name', kind: 'text' as const, required: true, description: 'Park name' },
            { name: 'acres', kind: 'number' as const, minimum: 0.1, unit: 'acres', description: 'Park acreage' },
          ],
        },
      ],
    };
    const { compileModuleDraft } = await import('@briand/shared/module-compiler');
    const compiledParks = await compileModuleDraft(localParksDraft);
    assert.equal(compiledParks.ok, true);
    if (!compiledParks.ok) return;
    await browser.import(compiledParks.compiled.bundle);
    const j6 = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Create a private Film screenings collection to track cinema showtimes and projection formats.',
        conversationKey: 'f9-conv-film-006',
      },
      'f9-j6',
    );
    await until(
      () => ledger.get(owner, j6.id).status === 'waiting_review',
      'Film screenings proposes despite Local parks import',
    );
    assert.equal((resultsByTurn.film as Record<string, unknown>).status, 'waiting_review');

    // 7. Hard 1-repair cap: 1st invalid -> invalid_draft, 2nd invalid -> draft_failed, 3rd (even valid!) -> draft_failed!
    const j7 = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'THIRD_REPAIR_BLOCK create a private catalog of telescope observations',
        conversationKey: 'f9-conv-repair-7',
      },
      'f9-j7',
    );
    await until(() => ledger.get(owner, j7.id).status === 'succeeded', 'repair cap finishes');
    const [rep1, rep2, rep3] = resultsByTurn.repairs as Array<Record<string, unknown>>;
    assert.equal(rep1.status, 'invalid_draft');
    assert.equal(rep2.status, 'draft_failed');
    assert.equal(rep3.status, 'draft_failed');
  } finally {
    await env.cleanup();
  }
});

test('Finding #16: ENBOX_MODULE_AUTHORING surfaces all three modes through GET /session while keeping old imports readable when disabled, and edit safety checks carry owner usage scope', async () => {
  const express = (await import('express')).default;
  const env = await createWorkspaceTestEnv({
    prefix: 'finding16',
    startWithoutStock: true,
    dwnMode: 'worker-runtime',
    autoSeal: false,
    pollMs: 15,
  });
  const { f, owner, ledger, coordinator, sealSession } = env;

  try {
    // Import a private collection first so we prove it stays readable even when authoring is 'disabled'.
    const { compileModuleDraft } = await import('@briand/shared/module-compiler');
    const compiled = await compileModuleDraft(createTelescopeObservationsDraft());
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    const browser = new BrowserProtocolService({
      getEnbox: async () => (await f.acquire()).enbox,
      authorizeProtocol: bundle => f.approveModule(bundle),
      validateSchema: validateImportedSchema,
    });
    const imported = await browser.import(compiled.compiled.bundle);
    await browser.authorize(imported.id);
    const savedTarget = await browser.save(imported.id, {
      path: 'target',
      data: {
        targetId: 'M31',
        name: 'Andromeda Galaxy',
        objectClass: 'galaxy',
        constellation: 'Andromeda',
        source: { kind: 'import', uri: 'https://example.org/m31', observedAt: '2026-06-01T00:00:00Z' },
      },
      idempotencyKey: 'f16-seed-m31-00001',
    });
    assert.equal(savedTarget.committed, true);

    await sealSession([compiled.compiled.bundle]);

    const capturedScopes: Array<{ stage: string; accountId?: string; operationId?: string; purpose?: string }> = [];
    const stubSafety = {
      check: async (req: { stage: string }) => {
        const scope = currentUsageScope();
        capturedScopes.push({
          stage: req.stage,
          accountId: scope?.accountId,
          operationId: scope?.operationId,
          purpose: scope?.purpose,
        });
        return { allowed: true };
      },
    };

    let sawProposeWhenDisabled = false;
    const inference = createStubInference({
      model: 'scripted',
      run: async input => {
        const propose = input.tools?.find(t => t.definition.function.name === 'module_propose');
        const last = input.messages.at(-1)?.content ?? '';
        if (last.includes('DISABLED_MODE_CHECK')) {
          sawProposeWhenDisabled = Boolean(propose);
          return reply('Checked disabled mode.');
        }
        assert.ok(propose, 'module_propose expected in enabled mode');
        await propose.execute(
          {
            draft: createOpenWeightModelsDraft(),
            whyExistingFallShort: 'Need models catalog.',
            alternatives: [
              {
                module: 'https://enbox.id/modules/bookmarks/v1',
                label: 'Bookmarks',
                whyInsufficient: 'Links only.',
                lostInformation: ['benchmarks'],
              },
            ],
          },
          { signal: new AbortController().signal, callId: 'f16-propose' },
        );
        return reply('Proposed models.');
      },
    });

    // 1. Exercise all three ENBOX_MODULE_AUTHORING modes via real HTTP GET /api/background/session!
    for (const mode of ['opt-in', 'enabled', 'disabled'] as const) {
      const ws = env.createWorkspace({ inference, safety: stubSafety as any, moduleAuthoring: mode });
      const app = express();
      app.use(express.json());
      app.use(
        '/api/background',
        createBackgroundRouter({
          workspace: ws,
          auth: {
            account: () => owner,
            principal: () => owner,
            requireManagement: async () => owner,
          } as any,
        }),
      );
      const server = await new Promise<import('node:http').Server>(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      try {
        const port = (server.address() as { port: number }).port;
        const res = await fetch(`http://127.0.0.1:${port}/api/background/session`, {
          headers: { connection: 'close' },
        });
        assert.equal(res.status, 200);
        const body = (await res.json()) as { ready: boolean; moduleAuthoring: string };
        assert.equal(body.ready, true);
        assert.equal(body.moduleAuthoring, mode);
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }

    // 2. When disabled: module_propose is NOT exposed even with allowModuleAuthoring: true,
    //    AND previously imported private collections stay fully readable!
    const disabledRunner = new BackgroundJobRunner(ledger, { pollMs: 15 });
    const disabledCoordinator = { ...coordinator, jobRunner: disabledRunner } as unknown as CloudCoordinator;
    const disabledWs = new BackgroundWorkspace(disabledCoordinator, {
      inference,
      safety: stubSafety as any,
      moduleAuthoring: 'disabled',
    });
    disabledWs.start();
    try {
      const disabledTurn = disabledWs.submit(
        owner,
        'assistant.turn',
        {
          text: 'DISABLED_MODE_CHECK catalog open-weight models',
          conversationKey: 'f16-disabled-conv-01',
          allowModuleAuthoring: true,
        },
        'f16-disabled-1',
      );
      await until(() => ledger.get(owner, disabledTurn.id).status === 'succeeded', 'disabled turn completes');
      assert.equal(sawProposeWhenDisabled, false, 'module_propose must stay hidden when mode is disabled');
      const dirWhenDisabled = await disabledWs.capture.directory(owner);
      assert.ok(
        dirWhenDisabled.some(item => item.bundle.definition.module === compiled.compiled.moduleUri),
        'old private collection stays in directory when disabled',
      );
      const readableRecords = await disabledWs.capture.records(owner, compiled.compiled.moduleUri, 'target');
      assert.equal(readableRecords.length, 1);
      assert.equal(readableRecords[0].data.targetId, 'M31');
    } finally {
      await disabledRunner.close();
    }

    // 3. Edit safety check executes inside owner's usage scope (NOT unscoped/system)!
    const enabledWs = env.createWorkspace({
      inference,
      safety: stubSafety as any,
      moduleAuthoring: 'enabled',
    });
    enabledWs.start();
    const editTurn = enabledWs.submit(
      owner,
      'assistant.turn',
      {
        text: 'Catalog published open-weight models by benchmark and hardware requirements.',
        conversationKey: 'f16-edit-scope-conv-2',
      },
      'f16-edit-1',
    );
    await until(() => ledger.get(owner, editTurn.id).status === 'waiting_review', 'edit scope proposal wait');
    assert.ok(
      capturedScopes.some(s => s.accountId === owner && s.operationId === editTurn.id),
      `initial proposal safety check must carry owner scope: ${JSON.stringify(capturedScopes)}`,
    );
    const prop = jobModuleProposal(ledger.get(owner, editTurn.id))!;
    const detail = enabledWs.getModuleProposal(owner, editTurn.id);
    capturedScopes.length = 0;

    await enabledWs.decideModuleProposal(owner, editTurn.id, {
      proposalId: prop.proposalId,
      revision: prop.revision,
      proposalHash: prop.proposalHash,
      contractHash: prop.contractHash,
      action: 'edit',
      draft: { ...detail.draft, title: 'Open-weight AI models (edited)' },
    });
    assert.equal(capturedScopes.length, 1, 'edit must invoke safety check');
    assert.equal(capturedScopes[0].accountId, owner, 'edit safety check must be attributed to owner account');
    assert.equal(capturedScopes[0].purpose, 'safety');
    assert.equal(capturedScopes[0].operationId, `module-proposal-edit:${editTurn.id}:rev-1`);
  } finally {
    await env.cleanup();
  }
});

test('Recheck #1, #2, #6, #7, #9, #10, #12 & Security: review edits/dismissals enforce typed links, 51-row dismissal keeps row 51, transient readback retries, generic cancel blocks during importing, clarify/changed-draft guards, interrupted stream & reopened SQLite checkpoint scrub markers', async () => {
  const { createServer } = await import('node:http');
  const alt = [
    {
      module: 'https://enbox.id/modules/bookmarks/v1',
      label: 'Bookmarks',
      whyInsufficient: 'Links only.',
      lostInformation: ['structured fields'],
    },
  ];
  const DISMISSED_MARKER = 'DISMISSED_TELESCOPE_SECRET_9911';
  const STREAM_MARKER = 'INTERRUPTED_STREAM_SECRET_8822';
  let clarifyResult: Record<string, unknown> | undefined;
  let sameTitleChangedResult: Record<string, unknown> | undefined;
  let badLinkChatResult: Record<string, unknown> | undefined;
  let importedModelUri = '';
  let importedVinylUri = '';

  const derivedFixture = structuredClone(openWeightFixture);
  derivedFixture.release[1].baseReleaseIds = [String(derivedFixture.release[0].releaseId)];

  const fiftyOneSpecimensDraft = {
    version: 1 as const,
    title: 'Field specimens',
    purpose: 'Track collected botanical field specimens with site plots and taxonomy.',
    notFor: 'Do not use for groceries, general notes, or shopping lists.',
    provenance: 'required' as const,
    types: [
      {
        name: 'specimen',
        oneRecord: 'One collected botanical field specimen',
        description: 'A collected botanical field specimen with stable catalog ID.',
        identityKind: 'entity' as const,
        identity: ['specimenId'],
        updateRule: 'Update in place by specimenId when taxonomy or plot details are revised.',
        missingValueRule: 'Omit unknown fields rather than inventing values.',
        fields: [
          { name: 'specimenId', kind: 'id' as const, required: true, description: 'Catalog ID', example: 'spec-01' },
          {
            name: 'species',
            kind: 'text' as const,
            required: true,
            description: 'Binomial species name',
            example: 'Quercus alba',
          },
          { name: 'site', kind: 'text' as const, required: true, description: 'Collection site', example: 'Plot 1' },
        ],
      },
    ],
  };

  const renameDraft = {
    version: 1 as const,
    title: 'Vinyl pressings',
    purpose: 'Track vinyl record pressings and individual track listings by pressing ID.',
    notFor: 'Do not use for streaming bookmarks or general shopping lists.',
    provenance: 'required' as const,
    types: [
      {
        name: 'pressing',
        oneRecord: 'One physical vinyl pressing',
        description: 'A vinyl pressing identified by catalog pressing ID.',
        identityKind: 'entity' as const,
        identity: ['pressingId'],
        updateRule: 'Update in place by pressingId.',
        missingValueRule: 'Omit unknown fields.',
        fields: [
          { name: 'pressingId', kind: 'id' as const, required: true, description: 'Pressing ID', example: 'vp-01' },
          { name: 'album', kind: 'text' as const, required: true, description: 'Album title', example: 'Kind of Blue' },
        ],
      },
      {
        name: 'track',
        oneRecord: 'One track belonging to a vinyl pressing',
        description: 'A track entry referencing its parent vinyl pressing.',
        identityKind: 'entity' as const,
        identity: ['trackId'],
        updateRule: 'Update in place by trackId.',
        missingValueRule: 'Omit unknown fields.',
        fields: [
          { name: 'trackId', kind: 'id' as const, required: true, description: 'Track ID', example: 'tr-01' },
          {
            name: 'pressingId',
            kind: 'id' as const,
            required: true,
            description: 'Parent pressing ID',
            references: { type: 'pressing', field: 'pressingId' },
            example: 'vp-01',
          },
          { name: 'title', kind: 'text' as const, required: true, description: 'Track title', example: 'So What' },
        ],
      },
    ],
  };

  const fiftyOneSpecimens = Array.from({ length: 51 }, (_, i) => ({
    specimenId: `spec-batch-${String(i + 1).padStart(2, '0')}`,
    species: `Flora specimen ${i + 1}`,
    site: `Plot ${i + 1}`,
    source: { kind: 'import', uri: `https://example.org/specimens/${i + 1}`, observedAt: '2026-10-15T12:00:00Z' },
  }));

  const inference = createStubInference({
    model: 'scripted',
    run: async input => {
      const last = input.messages.at(-1)?.content ?? '';
      const propose = input.tools?.find(t => t.definition.function.name === 'module_propose');
      if (input.research === false) return reply('Finished proposal turn.');
      if (last.includes('Compare open-weight models by GPU memory and benchmark scores')) {
        const res = await propose!.execute(
          { draft: createOpenWeightModelsDraft(), whyExistingFallShort: 'Compare.', alternatives: alt },
          { signal: new AbortController().signal, callId: 'clarify-1' },
        );
        clarifyResult = res.result as Record<string, unknown>;
        return reply('Clarified.');
      }
      if (last.includes('SAME_TITLE_CHANGED_FIELDS')) {
        await propose!.execute(
          { draft: createTelescopeObservationsDraft(), whyExistingFallShort: 'Astronomy.', alternatives: alt },
          { signal: new AbortController().signal, callId: 'stc-1' },
        );
        const baseTele = createTelescopeObservationsDraft();
        const modified = {
          ...baseTele,
          types: baseTele.types.map((t, i) =>
            i === 0
              ? { ...t, fields: [...t.fields, { name: 'extraNote', kind: 'text' as const, description: 'Extra note' }] }
              : t,
          ),
        };
        const res2 = await propose!.execute(
          { draft: modified, whyExistingFallShort: 'Astronomy.', alternatives: alt },
          { signal: new AbortController().signal, callId: 'stc-2' },
        );
        sameTitleChangedResult = res2.result as Record<string, unknown>;
        return reply('Proposed.');
      }
      if (last.includes('herbarium specimen')) {
        await propose!.execute(
          {
            draft: fiftyOneSpecimensDraft,
            whyExistingFallShort: 'Need 51 field specimens catalog.',
            alternatives: alt,
            stagedRows: { specimen: fiftyOneSpecimens },
          },
          { signal: new AbortController().signal, callId: 'chunk-51' },
        );
        return reply('Proposed 51 specimens.');
      }
      if (last.includes('DERIVED_EDIT_CHECK')) {
        await propose!.execute(
          {
            draft: createOpenWeightModelsDraft(),
            whyExistingFallShort: 'Need open-weight models catalog with link validation.',
            alternatives: alt,
            stagedRows: derivedFixture,
          },
          { signal: new AbortController().signal, callId: 'derived-1' },
        );
        return reply('Proposed open-weight models.');
      }
      if (last.includes('ORDINARY_BAD_LINK_SAVE')) {
        const saveTool = input.tools!.find(t => t.definition.function.name === 'records_save')!;
        const res = await saveTool.execute(
          {
            module: importedModelUri,
            path: 'runtime',
            records: [
              {
                runId: 'rt-bad-link-chat',
                artifactId: 'nonexistent-artifact-999',
                kind: 'measured',
                engine: 'llama.cpp',
                engineVersion: 'b5000',
                device: 'Demo GPU',
                deviceCount: 1,
                contextTokens: 4096,
                batchSize: 1,
                peakDeviceMemoryGiB: 4.0,
                source: { kind: 'measurement', uri: 'https://example.org/run', observedAt: '2026-10-15T12:00:00Z' },
              },
            ],
          },
          { signal: new AbortController().signal, callId: 'bad-link-save' },
        );
        badLinkChatResult = res.result as Record<string, unknown>;
        return reply('Rejected dangling artifact link.');
      }
      if (last.includes('vinyl pressings and track listings')) {
        await propose!.execute(
          {
            draft: renameDraft,
            whyExistingFallShort: 'Need pressing and track relational catalog.',
            alternatives: alt,
            stagedRows: {
              pressing: [
                {
                  pressingId: 'vp-orig',
                  album: 'Kind of Blue',
                  source: { kind: 'import', uri: 'https://example.org/vp', observedAt: '2026-10-15T12:00:00Z' },
                },
              ],
              track: [
                {
                  trackId: 'tr-1',
                  pressingId: 'vp-orig',
                  title: 'So What',
                  source: { kind: 'import', uri: 'https://example.org/tr', observedAt: '2026-10-15T12:00:00Z' },
                },
              ],
            },
          },
          { signal: new AbortController().signal, callId: 'rename-1' },
        );
        return reply('Proposed vinyl pressings.');
      }
      if (last.includes('EVOLVE_VINYL_V2')) {
        const evolvedDraft = {
          ...renameDraft,
          types: renameDraft.types.map(t =>
            t.name === 'pressing'
              ? {
                  ...t,
                  fields: [
                    ...t.fields,
                    { name: 'pricePaid', kind: 'money' as const, minimum: 0, description: 'Price paid for pressing' },
                  ],
                }
              : t,
          ),
        };
        await propose!.execute(
          {
            draft: evolvedDraft,
            evolveModuleUri: importedVinylUri,
            whyExistingFallShort: 'Add structured purchase price to vinyl pressings.',
            alternatives: alt,
          },
          { signal: new AbortController().signal, callId: 'evolve-v2' },
        );
        return reply('Proposed vinyl pressings v2.');
      }
      if (last.includes('DISMISS_CHECKPOINT_SCRUB')) {
        await propose!.execute(
          {
            draft: createTelescopeObservationsDraft(),
            whyExistingFallShort: 'Telescope log.',
            alternatives: alt,
            stagedRows: {
              target: [
                {
                  targetId: 'M99',
                  name: DISMISSED_MARKER,
                  objectClass: 'galaxy',
                  constellation: 'Coma Berenices',
                  source: { kind: 'import', uri: 'https://example.org/m99', observedAt: '2026-10-15T12:00:00Z' },
                },
              ],
            },
          },
          { signal: new AbortController().signal, callId: 'scrub-1' },
        );
        return reply('Proposed telescope.');
      }
      return reply('Done.');
    },
  });

  const env = await createWorkspaceTestEnv({
    prefix: 'recheck',
    startWithoutStock: true,
    dwnMode: 'worker-runtime',
    autoSeal: false,
    pollMs: 15,
    inference,
    workspace: { moduleAuthoring: 'enabled' },
  });
  const { f, owner, ledger, workspace, sealSession } = env;
  const browser = new BrowserProtocolService({
    getEnbox: async () => (await f.acquire()).enbox,
    authorizeProtocol: bundle => f.approveModule(bundle),
    validateSchema: validateImportedSchema,
  });

  const approveAndAuthorizeProposal = async (jobId: string, existingBundles: ProtocolBundle[]) => {
    const p = jobModuleProposal(ledger.get(owner, jobId))!;
    const detail = workspace.getModuleProposal(owner, jobId);
    await workspace.decideModuleProposal(owner, jobId, {
      proposalId: p.proposalId,
      revision: p.revision,
      proposalHash: p.proposalHash,
      contractHash: p.contractHash,
      action: 'reserve_import',
    });
    const imp = await browser.import(detail.bundle);
    const reread = await browser.bundle(detail.bundle.definition.module);
    const hashHex = createHash('sha256').update(moduleFingerprintSource(reread)).digest('hex');
    await workspace.decideModuleProposal(owner, jobId, {
      proposalId: p.proposalId,
      revision: p.revision,
      proposalHash: p.proposalHash,
      contractHash: p.contractHash,
      action: 'approve_imported',
      importedBundleHash: hashHex,
    });
    await browser.authorize(imp.id);
    const allBundles = [...existingBundles, reread];
    await sealSession(allBundles);
    await workspace.authorizeJob(owner, jobId, [reread.definition.module], 'write');
    return { bundle: reread, allBundles };
  };

  try {
    await sealSession([], ['read', 'write'], { includeModuleRequests: true });
    workspace.start();

    // 1. Recheck #9: "Compare open-weight models by GPU memory and benchmark scores" returns clarify_first (no review card!).
    const clarifyTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Compare open-weight models by GPU memory and benchmark scores',
        conversationKey: 'recheck-clarify-conv-01',
      },
      'recheck-clarify-1',
    );
    await until(() => ledger.get(owner, clarifyTurn.id).status === 'succeeded', 'clarify turn');
    assert.equal(clarifyResult?.status, 'clarify_first');

    // 2. Recheck #10, #2 & #S2: Same title + same type names with changed field -> proposal_already_pending;
    //    use_existing rejects reserved/platform URI; generic ledger.cancel is blocked during importing!
    const stcTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'SAME_TITLE_CHANGED_FIELDS create a private telescope log',
        conversationKey: 'recheck-stc-conv-00002',
      },
      'recheck-stc-1',
    );
    await until(() => ledger.get(owner, stcTurn.id).status === 'waiting_review', 'stc wait');
    assert.equal(sameTitleChangedResult?.status, 'proposal_already_pending');
    const stcProp = jobModuleProposal(ledger.get(owner, stcTurn.id))!;
    await assert.rejects(
      () =>
        workspace.decideModuleProposal(owner, stcTurn.id, {
          proposalId: stcProp.proposalId,
          revision: stcProp.revision,
          proposalHash: stcProp.proposalHash,
          contractHash: stcProp.contractHash,
          action: 'use_existing',
          existingModuleUri: BriandProtocol.definition.module,
        }),
      /allowed personal collection/,
    );
    await workspace.decideModuleProposal(owner, stcTurn.id, {
      proposalId: stcProp.proposalId,
      revision: stcProp.revision,
      proposalHash: stcProp.proposalHash,
      contractHash: stcProp.contractHash,
      action: 'reserve_import',
    });
    assert.throws(() => ledger.cancel(owner, stcTurn.id), /already in progress/);
    // Bump back to pending, then cancel cleanly so no active draft overlaps later tests!
    const bumped = await workspace.decideModuleProposal(owner, stcTurn.id, {
      proposalId: stcProp.proposalId,
      revision: stcProp.revision,
      proposalHash: stcProp.proposalHash,
      contractHash: stcProp.contractHash,
      action: 'bump_version',
    });
    const bp = jobModuleProposal(bumped)!;
    await workspace.decideModuleProposal(owner, stcTurn.id, {
      proposalId: bp.proposalId,
      revision: bp.revision,
      proposalHash: bp.proposalHash,
      contractHash: bp.contractHash,
      action: 'cancel',
    });

    // 3. Recheck #7 & #6: 51 specimens — dismiss row 1, approve 49 on card 1 -> card 2 shows row 51, final total = 51 (50 saved, 1 dismissed)!
    const fiftyOneTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Create a private botanical herbarium specimen collection',
        conversationKey: 'recheck-51-conv-000003',
      },
      'recheck-51-1',
    );
    await until(() => ledger.get(owner, fiftyOneTurn.id).status === 'waiting_review', '51 proposal wait', 45_000);
    const { bundle: bundle51, allBundles: bundlesAfter51 } = await approveAndAuthorizeProposal(fiftyOneTurn.id, []);
    await until(() => ledger.get(owner, fiftyOneTurn.id).status === 'waiting_review', '51 chunk 0 review', 45_000);
    const chunk0Revs = (await workspace.reviews(owner)).filter(
      r => r.jobId === fiftyOneTurn.id && r.status === 'pending',
    );
    assert.equal(chunk0Revs.length, 50);
    await workspace.decideReviews(
      owner,
      chunk0Revs.map((r, idx) =>
        idx === 0
          ? { reviewId: r.reviewId, verdict: 'dismissed' as const }
          : { reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data },
      ),
      'recheck-51-chunk0',
    );
    await until(
      () => ['waiting_review', 'succeeded', 'failed'].includes(ledger.get(owner, fiftyOneTurn.id).status),
      '51 chunk 1 review',
      45_000,
    );
    assert.equal(
      ledger.get(owner, fiftyOneTurn.id).status,
      'waiting_review',
      'chunk 1 MUST appear for row 51 after dismissing row 1 of chunk 0',
    );
    const chunk1Revs = (await workspace.reviews(owner)).filter(
      r => r.jobId === fiftyOneTurn.id && r.status === 'pending',
    );
    assert.equal(chunk1Revs.length, 1);
    assert.equal(chunk1Revs[0].candidate.data.specimenId, 'spec-batch-51');

    // Also simulate ONE transient empty readback right after approving row 51 -> retry absorbs it!
    const origRecords = workspace.capture.records.bind(workspace.capture);
    let injectedEmptyRead = false;
    workspace.capture.records = async (...args) => {
      if (!injectedEmptyRead && args[1] === bundle51.definition.module && args[2] === 'specimen') {
        const real = await origRecords(...args);
        if (real.length === 50) {
          injectedEmptyRead = true;
          return [];
        }
        return real;
      }
      return origRecords(...args);
    };
    try {
      await workspace.decideReviews(
        owner,
        [{ reviewId: chunk1Revs[0].reviewId, verdict: 'approved', data: chunk1Revs[0].candidate.data }],
        'recheck-51-chunk1',
      );
      await until(
        () => ['succeeded', 'failed'].includes(ledger.get(owner, fiftyOneTurn.id).status),
        '51 finish',
        45_000,
      );
    } finally {
      workspace.capture.records = origRecords;
    }
    assert.equal(
      ledger.get(owner, fiftyOneTurn.id).status,
      'succeeded',
      `${ledger.get(owner, fiftyOneTurn.id).error?.message}`,
    );
    assert.equal(injectedEmptyRead, true, 'transient empty readback was triggered and absorbed cleanly');
    assert.equal((await workspace.capture.records(owner, bundle51.definition.module, 'specimen')).length, 50);
    const counts51 = ledger.getModuleProposalCheckpoint(owner, fiftyOneTurn.id).proposal?.ingestionState?.counts;
    assert.equal(counts51?.saved, 50);
    assert.equal(counts51?.dismissed, 1);

    // 4. Recheck #1: Review edits & same-type dismissal enforce typed links (edit 4B releaseId, edit benchmark cross-release artifact, dismiss 4B with derived 8B, ordinary chat bad link)!
    const linkTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'DERIVED_EDIT_CHECK catalog published open-weight models',
        conversationKey: 'recheck-links-conv-004',
      },
      'recheck-links-1',
    );
    await until(() => ledger.get(owner, linkTurn.id).status === 'waiting_review', 'derived proposal wait', 45_000);
    const { bundle: modelBundle, allBundles: bundlesAfterModel } = await approveAndAuthorizeProposal(
      linkTurn.id,
      bundlesAfter51,
    );
    importedModelUri = modelBundle.definition.module;
    await until(() => ledger.get(owner, linkTurn.id).status === 'waiting_review', 'derived release review', 45_000);
    const relRevs = (await workspace.reviews(owner)).filter(r => r.jobId === linkTurn.id && r.status === 'pending');
    const rev4B = relRevs.find(r => r.candidate.data.releaseId === derivedFixture.release[0].releaseId)!;
    const rev8B = relRevs.find(r => r.candidate.data.releaseId === derivedFixture.release[1].releaseId)!;

    // 4a. Dismiss 4B while approving derived 8B (which cites 4B in baseReleaseIds!) -> 8B MUST NOT commit with missing base!
    await workspace.decideReviews(
      owner,
      [
        { reviewId: rev4B.reviewId, verdict: 'dismissed' },
        { reviewId: rev8B.reviewId, verdict: 'approved', data: rev8B.candidate.data },
      ],
      'recheck-dismiss-base-4b',
    );
    await until(
      () => ['waiting_review', 'succeeded', 'failed'].includes(ledger.get(owner, linkTurn.id).status),
      'derived 8B blocked on missing base',
      45_000,
    );
    assert.equal(
      ledger.get(owner, linkTurn.id).status,
      'waiting_review',
      '8B must reopen as invalid instead of committing with missing base 4B',
    );
    assert.equal(ledger.get(owner, linkTurn.id).error?.code, 'CAPTURE_SCHEMA_INVALID');
    assert.equal((await workspace.capture.records(owner, importedModelUri, 'release')).length, 0);

    // Approve 8B with baseReleaseIds cleared -> commits 8B; 4B artifacts stay blocked, 8B artifact commits!
    const reopened8B = (await workspace.reviews(owner)).find(r => r.jobId === linkTurn.id && r.status === 'pending')!;
    const clean8B = { ...reopened8B.candidate.data };
    delete clean8B.baseReleaseIds;
    await workspace.decideReviews(
      owner,
      [{ reviewId: reopened8B.reviewId, verdict: 'approved', data: clean8B }],
      'recheck-approve-8b-clean',
    );
    await until(
      () => ['waiting_review', 'succeeded', 'failed'].includes(ledger.get(owner, linkTurn.id).status),
      'artifact layer after 8B',
      45_000,
    );
    // Seed a 4B release & 4B artifact directly so we can test cross-release benchmark edit!
    const rel4BEdited = { ...openWeightFixture.release[0], releaseId: 'example/Orchid-4B@edited' };
    await workspace.data(owner, {
      operation: 'commit',
      module: importedModelUri,
      path: 'release',
      operationId: 'seed-4b-edited',
      data: rel4BEdited,
    });
    await workspace.data(owner, {
      operation: 'commit',
      module: importedModelUri,
      path: 'artifact',
      operationId: 'seed-4b-art-edited',
      data: {
        ...openWeightFixture.artifact[0],
        artifactId: 'example/Orchid-4B@edited#gguf',
        releaseId: 'example/Orchid-4B@edited',
      },
    });

    // Artifact layer should ONLY stage 8B's artifact (4B's original artifact citing unedited releaseId is blocked!).
    const artRevs = (await workspace.reviews(owner)).filter(r => r.jobId === linkTurn.id && r.status === 'pending');
    assert.equal(artRevs.length, 1);
    assert.equal(artRevs[0].candidate.data.releaseId, openWeightFixture.release[1].releaseId);
    await workspace.decideReviews(
      owner,
      [{ reviewId: artRevs[0].reviewId, verdict: 'approved', data: artRevs[0].candidate.data }],
      'recheck-approve-8b-art',
    );

    // Step through remaining layers until benchmark layer arrives, then edit 8B's benchmark to cite 4B's artifact!
    let sawBenchmarkMismatchReject = false;
    for (let step = 0; step < 8; step++) {
      await until(
        () => ['waiting_review', 'succeeded', 'failed'].includes(ledger.get(owner, linkTurn.id).status),
        `layer step ${step}`,
        45_000,
      );
      if (ledger.get(owner, linkTurn.id).status !== 'waiting_review') break;
      const pending = (await workspace.reviews(owner)).filter(r => r.jobId === linkTurn.id && r.status === 'pending');
      const benchRev = pending.find(r => r.candidate.path === 'benchmark');
      if (benchRev && !sawBenchmarkMismatchReject) {
        // Edit 8B benchmark to cite 4B's artifact -> MUST be rejected with CAPTURE_SCHEMA_INVALID!
        await workspace.decideReviews(
          owner,
          [
            {
              reviewId: benchRev.reviewId,
              verdict: 'approved',
              data: { ...benchRev.candidate.data, artifactId: 'example/Orchid-4B@edited#gguf' },
            },
          ],
          'recheck-bad-cross-art',
        );
        await until(
          () =>
            ledger.get(owner, linkTurn.id).status === 'waiting_review' &&
            ledger.get(owner, linkTurn.id).error?.code === 'CAPTURE_SCHEMA_INVALID',
          'cross-artifact rejection',
          45_000,
        );
        assert.equal(
          (await workspace.capture.records(owner, importedModelUri, 'benchmark')).length,
          0,
          'mismatched benchmark must NOT save',
        );
        sawBenchmarkMismatchReject = true;
        // Now dismiss it cleanly to finish the turn.
        const reopenBench = (await workspace.reviews(owner)).find(
          r => r.jobId === linkTurn.id && r.status === 'pending',
        )!;
        await workspace.decideReviews(
          owner,
          [{ reviewId: reopenBench.reviewId, verdict: 'dismissed' }],
          'recheck-dismiss-bench',
        );
      } else {
        await workspace.decideReviews(
          owner,
          pending.map(r => ({ reviewId: r.reviewId, verdict: 'dismissed' as const })),
          `recheck-dismiss-${step}`,
        );
      }
    }
    assert.equal(sawBenchmarkMismatchReject, true);

    // 4b. Ordinary chat save referencing a missing artifact ID MUST fail cleanly and NEVER save!
    const badChatSave = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'ORDINARY_BAD_LINK_SAVE save runtime run for missing artifact',
        conversationKey: 'recheck-badlink-conv-5',
      },
      'recheck-badlink-1',
    );
    await until(() => ledger.get(owner, badChatSave.id).status === 'succeeded', 'ordinary bad-link chat turn', 45_000);
    assert.equal(badLinkChatResult?.status, 'invalid_records');
    assert.equal(badLinkChatResult?.code, 'CAPTURE_INVALID_REFERENCE');
    assert.equal((await workspace.capture.records(owner, importedModelUri, 'runtime')).length, 0);

    // 4c. Recheck #1 direct parent-ID edit during review: editing pressingId from vp-orig -> vp-edited
    //     MUST block the child track still referencing vp-orig (0 tracks saved, 1 pressing saved)!
    const renameTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Create a private vinyl pressings and track listings collection',
        conversationKey: 'recheck-rename-conv-06',
      },
      'recheck-rename-1',
    );
    await until(() => ledger.get(owner, renameTurn.id).status === 'waiting_review', 'rename proposal wait', 45_000);
    const { bundle: vinylBundle, allBundles: bundlesAfterVinyl } = await approveAndAuthorizeProposal(
      renameTurn.id,
      bundlesAfterModel,
    );
    await until(() => ledger.get(owner, renameTurn.id).status === 'waiting_review', 'rename pressing review', 45_000);
    const pressRevs = (await workspace.reviews(owner)).filter(r => r.jobId === renameTurn.id && r.status === 'pending');
    assert.equal(pressRevs.length, 1);
    await workspace.decideReviews(
      owner,
      [
        {
          reviewId: pressRevs[0].reviewId,
          verdict: 'approved',
          data: { ...pressRevs[0].candidate.data, pressingId: 'vp-edited' },
        },
      ],
      'recheck-rename-pressing',
    );
    await until(
      () => ['succeeded', 'failed'].includes(ledger.get(owner, renameTurn.id).status),
      'rename turn finish',
      45_000,
    );
    assert.equal(
      ledger.get(owner, renameTurn.id).status,
      'succeeded',
      `${ledger.get(owner, renameTurn.id).error?.message}`,
    );
    const savedPressings = await workspace.capture.records(owner, vinylBundle.definition.module, 'pressing');
    const savedTracks = await workspace.capture.records(owner, vinylBundle.definition.module, 'track');
    assert.equal(savedPressings.length, 1);
    assert.equal(savedPressings[0].data.pressingId, 'vp-edited');
    assert.equal(savedTracks.length, 0, 'child referencing pre-edit pressingId vp-orig MUST NOT save!');
    const renameCounts = ledger.getModuleProposalCheckpoint(owner, renameTurn.id).proposal?.ingestionState?.counts;
    assert.equal(renameCounts?.saved, 1);
    assert.equal(renameCounts?.blocked, 1);
    importedVinylUri = vinylBundle.definition.module;

    // 4d. Strictly additive schema evolution via evolveModuleUri keeps the exact same URI in place (no /v2 churn!).
    const evolveTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'EVOLVE_VINYL_V2 create a private vinyl pressings collection with price field',
        conversationKey: 'recheck-evolve-conv-07',
      },
      'recheck-evolve-1',
    );
    await until(
      () => ledger.get(owner, evolveTurn.id).status === 'waiting_review',
      'evolve additive proposal wait',
      45_000,
    );
    const evolvedProp = jobModuleProposal(ledger.get(owner, evolveTurn.id))!;
    assert.equal(
      evolvedProp.moduleUri,
      importedVinylUri,
      'strictly additive evolveModuleUri must keep the same URI in place',
    );
    assert.equal(evolvedProp.upgradeMode, 'in_place_additive');
    const evolvedDetail = workspace.getModuleProposal(owner, evolveTurn.id);
    // In-place additive upgrade succeeds via BrowserProtocolService.import({ allowAdditiveUpgrade: true })!
    await browser.import({ ...evolvedDetail.bundle, allowAdditiveUpgrade: true });
    const upgradedBundle = await browser.bundle(importedVinylUri);
    assert.equal(
      createHash('sha256').update(moduleFingerprintSource(upgradedBundle)).digest('hex'),
      evolvedDetail.contractHash,
      'in-place additive upgrade must update stored contract fingerprint',
    );
    await workspace.decideModuleProposal(owner, evolveTurn.id, {
      proposalId: evolvedProp.proposalId,
      revision: evolvedProp.revision,
      proposalHash: evolvedProp.proposalHash,
      contractHash: evolvedProp.contractHash,
      action: 'cancel',
    });

    // 5. Correction to #12: Dismiss staged Telescope target, reopen SQLite ledger, and verify ZERO markers in entire checkpoint!
    const scrubTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'DISMISS_CHECKPOINT_SCRUB create a private telescope log',
        conversationKey: 'recheck-scrub-conv-006',
      },
      'recheck-scrub-1',
    );
    await until(() => ledger.get(owner, scrubTurn.id).status === 'waiting_review', 'scrub proposal wait', 45_000);
    await approveAndAuthorizeProposal(scrubTurn.id, bundlesAfterVinyl);
    await until(() => ledger.get(owner, scrubTurn.id).status === 'waiting_review', 'scrub target review', 45_000);
    const scrubRevs = (await workspace.reviews(owner)).filter(r => r.jobId === scrubTurn.id && r.status === 'pending');
    assert.equal(scrubRevs.length, 1);
    await workspace.decideReviews(
      owner,
      [{ reviewId: scrubRevs[0].reviewId, verdict: 'dismissed' }],
      'recheck-scrub-dismiss',
    );
    await until(() => ledger.get(owner, scrubTurn.id).status === 'succeeded', 'scrub turn finish', 45_000);

    const reopenedLedger = new BackgroundJobLedger({ path: env.ledgerPath, secret: env.secret });
    try {
      const rawRow = (reopenedLedger as any).row(owner, scrubTurn.id);
      const fullCheckpoint = rawRow.checkpoint
        ? (reopenedLedger as any).unseal(owner, scrubTurn.id, 'checkpoint', rawRow.checkpoint)
        : undefined;
      assert.ok(
        !JSON.stringify(fullCheckpoint).includes(DISMISSED_MARKER),
        `dismissed marker must not survive anywhere in reopened SQLite checkpoint: ${JSON.stringify(fullCheckpoint).slice(0, 400)}`,
      );
    } finally {
      reopenedLedger.close();
    }

    // 6. Recheck #12: Interrupted provider stream MUST NOT leak stagedRows marker in partialResult, and sanitizeToolResultForTrace strips quoted values!
    const streamServer = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const partialArgs = JSON.stringify({
        draft: { title: 'Secret' },
        stagedRows: { target: [{ name: STREAM_MARKER }] },
      }).slice(0, -5); // intentionally truncated!
      res.write(
        `data: ${JSON.stringify({ id: 'gen-interrupt', choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc-1', function: { name: 'module_propose', arguments: partialArgs } }] } }] })}\n\n`,
      );
      res.destroy(); // abrupt disconnect mid-stream!
    });
    await new Promise<void>(resolve => streamServer.listen(0, '127.0.0.1', resolve));
    try {
      const port = (streamServer.address() as { port: number }).port;
      const provider = new OpenRouterClient({
        apiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${port}`,
        model: 'test-model',
      });
      let caught: any;
      try {
        await provider.run({
          messages: [{ role: 'user', content: 'test' }],
          tools: [
            {
              definition: {
                type: 'function',
                function: {
                  name: 'module_propose',
                  description: 'test',
                  parameters: { type: 'object', properties: {} },
                },
              },
              execute: async () => ({ result: { status: 'ok' } }),
            },
          ],
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, 'interrupted stream should throw InferenceError');
      assert.ok(
        !JSON.stringify(caught.partialResult ?? {}).includes(STREAM_MARKER),
        `interrupted stream partialResult must redact module_propose stagedRows: ${JSON.stringify(caught.partialResult)}`,
      );
    } finally {
      streamServer.close();
    }

    const cleanDiagResult = sanitizeToolResultForTrace('module_propose', {
      status: 'invalid_draft',
      diagnostics: [{ path: '/stagedRows/target/0', message: 'Referenced target.id="SECRET_VAL" missing.' }],
    }) as { diagnostics: Array<{ message: string }> };
    assert.ok(!JSON.stringify(cleanDiagResult).includes('SECRET_VAL'));
  } finally {
    await env.cleanup();
  }
});
