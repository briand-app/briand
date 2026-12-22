import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { moduleFingerprintSource } from '@briand/shared/module-directory';
import { MODULE_PROPOSAL_WAIT_CODE, jobModuleProposal } from '@briand/shared/module-proposal';
import { BrowserProtocolService } from '@briand/web/browser-protocols';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import { sanitizeToolArgsForTrace } from './inference.js';
import { MemoryMcpServer, createDefaultLocalConnectorEntry } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { validateImportedSchema } from './schema-validation.js';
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

test('resumable private module proposal: opt-in gate, 1-repair compile, CAS edit/diff, SDK import, idempotent ack, wallet authorize, explicit first-batch save, undo, and second-wallet/MCP isolation', async () => {
  let sawProposeToolWithoutOptIn = false;
  let invalidRepairResult: Record<string, unknown> | undefined;
  let validProposeResult: Record<string, unknown> | undefined;
  let finishingPromptSawComparisonOffer = false;
  let reuseAttemptResult: Record<string, unknown> | undefined;

  const inference = createStubInference({
    model: 'scripted',
    run: async input => {
      const proposeTool = input.tools?.find(t => t.definition.function.name === 'module_propose');
      const lastUser = input.messages.at(-1)?.content ?? '';
      if (lastUser.includes('NO_OPT_IN_CHECK')) {
        sawProposeToolWithoutOptIn = Boolean(proposeTool);
        return reply('Checked tools without opt-in.');
      }
      if (lastUser.includes('SECOND_DUPLICATE_PROPOSE')) {
        assert.ok(proposeTool, 'module_propose must be attached when opted in');
        const dup = await proposeTool.execute(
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
          { signal: new AbortController().signal, callId: 'dup-propose' },
        );
        reuseAttemptResult = dup.result as Record<string, unknown>;
        return reply('Reusing existing private collection.');
      }
      const resumeSummary = input.resumeContext?.settlementSummary ?? '';
      if (input.research === false && resumeSummary.includes('read-only comparison app')) {
        finishingPromptSawComparisonOffer = true;
        return reply(
          'Created Open-weight AI models, saved your 10 verified rows, and I can build a read-only comparison app next.',
        );
      }
      assert.ok(proposeTool, 'module_propose tool should be exposed when opted in');
      // First call intentionally sends a broken draft (dangling link) to prove 1-repair diagnostics!
      const badDraft = createOpenWeightModelsDraft();
      const broken = {
        ...badDraft,
        types: badDraft.types.map(t =>
          t.name === 'artifact'
            ? {
                ...t,
                fields: t.fields.map(fld =>
                  fld.name === 'releaseId' ? { ...fld, references: { type: 'missing', field: 'releaseId' } } : fld,
                ),
              }
            : t,
        ),
      };
      const firstTry = await proposeTool.execute(
        {
          draft: broken,
          whyExistingFallShort:
            'Bookmarks only keep URLs and cannot track checkpoints, artifacts, benchmarks, or hardware memory runs.',
          alternatives: [
            {
              module: 'https://enbox.id/modules/bookmarks/v1',
              label: 'Bookmarks',
              whyInsufficient: 'Bookmarks only store URLs and titles.',
              lostInformation: [
                'quantized artifact links',
                'benchmark protocol & units',
                'hardware memory measurements',
              ],
            },
          ],
        },
        { signal: new AbortController().signal, callId: 'propose-1' },
      );
      invalidRepairResult = firstTry.result as Record<string, unknown>;

      // Second call repairs the draft and stages the 10 pilot fixture rows privately in the checkpoint!
      const secondTry = await proposeTool.execute(
        {
          draft: createOpenWeightModelsDraft(),
          whyExistingFallShort:
            'Bookmarks only keep URLs and cannot track checkpoints, artifacts, benchmarks, or hardware memory runs.',
          alternatives: [
            {
              module: 'https://enbox.id/modules/bookmarks/v1',
              label: 'Bookmarks',
              whyInsufficient: 'Bookmarks only store URLs and titles.',
              lostInformation: [
                'quantized artifact links',
                'benchmark protocol & units',
                'hardware memory measurements',
              ],
            },
          ],
          origins: ['https://example.org/models'],
          expectedSizeNote: '10 initial rows across 5 types (~4 KiB encrypted).',
          stagedRows: openWeightFixture,
        },
        { signal: new AbortController().signal, callId: 'propose-2' },
      );
      validProposeResult = secondTry.result as Record<string, unknown>;
      return reply('I designed a private Open-weight models collection for your review.');
    },
  });

  const env = await createWorkspaceTestEnv({
    prefix: 'proposal-workflow',
    startWithoutStock: true,
    dwnMode: 'worker-runtime',
    autoSeal: false,
    pollMs: 15,
    inference,
    workspace: { moduleAuthoring: 'opt-in' },
  });
  const { f, owner, ledger, runner, coordinator, workspace, sealSession } = env;
  const directoryEvents: string[] = [];
  workspace.listingChanges.add((evtOwner, topic) => {
    if (topic === 'directory') directoryEvents.push(evtOwner);
  });

  try {
    await sealSession([], ['read', 'write'], { includeModuleRequests: true });
    workspace.start();

    // 1. Without allowModuleAuthoring opt-in, module_propose is NOT attached.
    const noOptIn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'NO_OPT_IN_CHECK create a private catalog for AI models',
        conversationKey: 'no-opt-in-conv-key-1',
      },
      'no-opt-in-1',
    );
    await until(() => ledger.get(owner, noOptIn.id).status === 'succeeded', 'no-opt-in turn');
    assert.equal(sawProposeToolWithoutOptIn, false, 'module_propose stays hidden until owner opts in');

    // 2. With allowModuleAuthoring: true, turn repairs draft once and waits for typed proposal review!
    const turn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Create a private Open-weight models catalog and save these initial observations.',
        conversationKey: 'proposal-workflow-conv-1',
        allowModuleAuthoring: true,
      },
      'proposal-turn-1',
    );

    await until(
      () => ['waiting_review', 'failed', 'succeeded'].includes(ledger.get(owner, turn.id).status),
      'proposal wait',
    );
    const waitingJob = ledger.get(owner, turn.id);
    assert.equal(waitingJob.status, 'waiting_review', `${waitingJob.status}: ${waitingJob.error?.message}`);
    assert.equal(waitingJob.error?.code, MODULE_PROPOSAL_WAIT_CODE);
    assert.equal(invalidRepairResult?.status, 'invalid_draft');
    assert.equal(validProposeResult?.status, 'waiting_review');

    const proposal = jobModuleProposal(waitingJob);
    assert.ok(proposal, 'typed moduleProposal summary present on job.result');
    assert.equal(proposal.revision, 1);
    assert.equal(proposal.stagedRowCount, 10);
    // Private staged row data must NEVER leak into public job.result!
    assert.ok(
      !JSON.stringify(waitingJob.result).includes('Orchid 4B'),
      'staged fixture rows stay out of public job summary',
    );

    // Second wallet cannot inspect or decide this owner's proposal!
    assert.throws(() => workspace.getModuleProposal('did:jwk:other-owner', turn.id), /Job not found/);
    await assert.rejects(
      () =>
        workspace.decideModuleProposal('did:jwk:other-owner', turn.id, {
          proposalId: proposal.proposalId,
          revision: 1,
          proposalHash: proposal.proposalHash,
          contractHash: proposal.contractHash,
          action: 'cancel',
        }),
      /Job not found/,
    );

    // MCP connector cannot approve schema creation via job_answer / job_respond!
    const mcpEntry = await createDefaultLocalConnectorEntry({ ownerDid: owner, clientId: 'mcp-test-client' });
    const mcpJob = ledger.enqueue({
      ownerDid: owner,
      kind: 'assistant.turn',
      title: 'MCP proposal test',
      input: { text: 'test', conversationKey: 'mcp-proposal-conv-1', allowModuleAuthoring: true },
      idempotencyKey: 'mcp-prop-guard-1',
      origin: { channel: 'mcp', actorId: mcpEntry.spiffeId, grantGeneration: mcpEntry.grantGeneration },
    });
    const mcpLease = ledger.claim(60_000, ['assistant.turn']);
    assert.ok(mcpLease && mcpLease.job.id === mcpJob.id);
    ledger.wait(
      mcpLease,
      'waiting_review',
      { code: MODULE_PROPOSAL_WAIT_CODE, message: 'Review proposal.' },
      { moduleProposal: proposal },
    );
    const mcpServer = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: mcpEntry,
      background: workspace,
      store: new InMemoryMcpStore(),
      siteOrigin: 'https://briand.example',
    });
    const mcpStatus = (await mcpServer.callTool('job_status', { jobId: mcpJob.id })) as {
      approvalUrl?: string;
      moduleProposal?: { title?: string };
    };
    assert.match(mcpStatus.approvalUrl ?? '', /\?view=activity&job=/);
    assert.equal(mcpStatus.moduleProposal?.title, 'Open-weight models');
    await assert.rejects(
      () => mcpServer.callTool('job_respond', { jobId: mcpJob.id, action: 'answer', answer: 'approve it' }),
      /Review and approve private collection creation in Briand/,
    );
    ledger.cancel(owner, mcpJob.id);

    // 3. Edit the proposal: rename title and add an optional field -> revision 2 with diff!
    const detailV1 = workspace.getModuleProposal(owner, turn.id);
    const editedDraft = {
      ...detailV1.draft,
      title: 'Open-weight AI models',
      types: detailV1.draft.types.map(t =>
        t.name === 'release'
          ? {
              ...t,
              fields: [
                ...t.fields,
                { name: 'notes', kind: 'text' as const, maxLength: 500, description: 'Owner notes on this release' },
              ],
            }
          : t,
      ),
    };
    const editedJob = await workspace.decideModuleProposal(owner, turn.id, {
      proposalId: proposal.proposalId,
      revision: 1,
      proposalHash: proposal.proposalHash,
      contractHash: proposal.contractHash,
      action: 'edit',
      draft: editedDraft,
    });
    const proposalV2 = jobModuleProposal(editedJob)!;
    assert.equal(proposalV2.revision, 2);
    assert.equal(proposalV2.moduleUri, proposal.moduleUri, 'opaqueId and moduleUri remain stable across edits');
    assert.equal(proposalV2.diffFromPrevious?.contractChanged, true);
    assert.deepEqual(proposalV2.diffFromPrevious?.changedTypes[0]?.addedFields, ['notes']);

    // Stale approval using revision 1 or old hashes is rejected with 409 PROPOSAL_STALE!
    await assert.rejects(
      () =>
        workspace.decideModuleProposal(owner, turn.id, {
          proposalId: proposal.proposalId,
          revision: 1,
          proposalHash: proposal.proposalHash,
          contractHash: proposal.contractHash,
          action: 'approve_imported',
          importedBundleHash: proposal.contractHash,
        }),
      /changed or was already decided/,
    );

    // 4. Browser imports via SDK (ModulesConfigure store:false) + re-reads & verifies contractHash!
    const detailV2 = workspace.getModuleProposal(owner, turn.id);
    const browser = new BrowserProtocolService({
      getEnbox: async () => (await f.acquire()).enbox,
      authorizeProtocol: bundle => f.approveModule(bundle),
      validateSchema: validateImportedSchema,
    });
    const importedDetail = await browser.import(detailV2.bundle);
    assert.equal(importedDetail.authorized, false);
    const rereadBundle = await browser.bundle(detailV2.bundle.definition.module);
    const rereadHash = createHash('sha256').update(moduleFingerprintSource(rereadBundle)).digest('hex');
    assert.equal(rereadHash, detailV2.contractHash);

    // Reject wrong contract hash, then accept verified import -> transitions to waiting_permission + emits directory SSE!
    await assert.rejects(
      () =>
        workspace.decideModuleProposal(owner, turn.id, {
          proposalId: proposalV2.proposalId,
          revision: 2,
          proposalHash: proposalV2.proposalHash,
          contractHash: proposalV2.contractHash,
          action: 'approve_imported',
          importedBundleHash: '0'.repeat(64),
        }),
      /does not match/,
    );

    const permJob = await workspace.decideModuleProposal(owner, turn.id, {
      proposalId: proposalV2.proposalId,
      revision: 2,
      proposalHash: proposalV2.proposalHash,
      contractHash: proposalV2.contractHash,
      action: 'approve_imported',
      importedBundleHash: rereadHash,
    });
    assert.equal(permJob.status, 'waiting_permission');
    assert.deepEqual(
      (permJob.result as { permissionRequest?: { modules: string[]; access: string } }).permissionRequest,
      {
        modules: [detailV2.bundle.definition.module],
        access: 'write',
      },
    );
    assert.ok(directoryEvents.includes(owner), 'emits SSE directory invalidation on import');

    // Idempotent retry / lost ack / double-click returns the same waiting_permission job cleanly!
    const retryAck = await workspace.decideModuleProposal(owner, turn.id, {
      proposalId: proposalV2.proposalId,
      revision: 2,
      proposalHash: proposalV2.proposalHash,
      contractHash: proposalV2.contractHash,
      action: 'approve_imported',
      importedBundleHash: rereadHash,
    });
    assert.equal(retryAck.status, 'waiting_permission');

    // 5. Owner approves wallet access, reseals delegate with private definition, and resumes job!
    await browser.authorize(importedDetail.id);
    await sealSession([rereadBundle]);
    await workspace.authorizeJob(owner, turn.id, [rereadBundle.definition.module], 'write');

    // First batch of 10 staged rows confirms layer-by-layer (release -> artifact -> benchmark -> runtime -> ranking)!
    const approvedLayerCounts: number[] = [];
    for (let step = 0; step < 8; step++) {
      await until(
        () => ['waiting_review', 'failed', 'succeeded'].includes(ledger.get(owner, turn.id).status),
        `first-batch review step ${step}`,
      );
      const curr = ledger.get(owner, turn.id);
      if (curr.status !== 'waiting_review') break;
      const pending = (await workspace.reviews(owner)).filter(r => r.jobId === turn.id && r.status === 'pending');
      assert.ok(pending.length > 0, 'waiting_review has pending reviews');
      approvedLayerCounts.push(pending.length);
      await workspace.decideReviews(
        owner,
        pending.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
        `approve-first-batch-layer-${step}`,
      );
    }
    assert.deepEqual(
      approvedLayerCounts,
      [2, 2, 2, 2, 2],
      'dependency layers confirm in strict order (2 rows per layer)',
    );
    const finished = ledger.get(owner, turn.id);
    assert.equal(finished.status, 'succeeded', `${finished.status}: ${finished.error?.message}`);
    assert.equal(
      finishingPromptSawComparisonOffer,
      true,
      'finishing turn offers read-only comparison app without re-searching',
    );

    // Decrypted DWN readback verifies all 10 records across all 5 types!
    for (const [path, expectedRows] of Object.entries(openWeightFixture)) {
      const storedRows = await workspace.capture.records(owner, rereadBundle.definition.module, path);
      assert.equal(storedRows.length, expectedRows.length, path);
    }

    // 6. Undo one saved ranking record: upgrades to delete permission, removes only the record, and leaves sibling & private definition untouched!
    const receipts = await workspace.receipts(owner);
    const rankingReceipt = receipts.find(r => r.module === rereadBundle.definition.module && r.path === 'ranking')!;
    assert.ok(rankingReceipt);
    const undoJob = workspace.submit(
      owner,
      'capture.undo',
      { operationId: rankingReceipt.operationId },
      'undo-one-ranking',
    );
    await until(
      () => ['waiting_permission', 'succeeded', 'failed'].includes(ledger.get(owner, undoJob.id).status),
      'undo permission wait',
    );
    if (ledger.get(owner, undoJob.id).status === 'waiting_permission') {
      await f.approveModule(rereadBundle, 'delete');
      await sealSession([rereadBundle], ['read', 'write', 'delete']);
      await workspace.authorizeJob(owner, undoJob.id, [rereadBundle.definition.module], 'delete');
    }
    await until(() => ['succeeded', 'failed'].includes(ledger.get(owner, undoJob.id).status), 'undo ranking');
    assert.equal(ledger.get(owner, undoJob.id).status, 'succeeded', `${ledger.get(owner, undoJob.id).error?.message}`);
    assert.equal((await workspace.capture.records(owner, rereadBundle.definition.module, 'ranking')).length, 1);
    assert.equal(
      (await browser.bundle(rereadBundle.definition.module)).definition.module,
      rereadBundle.definition.module,
    );

    // 7. Re-asking for the same domain now detects the imported private collection and returns reuse_existing!
    const dupTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'SECOND_DUPLICATE_PROPOSE create a private AI model catalog',
        conversationKey: 'proposal-dup-conv-2',
        allowModuleAuthoring: true,
      },
      'proposal-dup-turn-2',
    );
    await until(
      () => ['succeeded', 'failed'].includes(ledger.get(owner, dupTurn.id).status),
      'duplicate proposal check',
    );
    assert.equal(reuseAttemptResult?.status, 'reuse_existing');
    assert.equal(reuseAttemptResult?.module, rereadBundle.definition.module);

    // 8. Kill switch (moduleAuthoring: 'disabled') disables new proposals without breaking existing imported collections!
    await runner.close();
    const disabledRunner = new BackgroundJobRunner(ledger, { pollMs: 15 });
    const disabledCoordinator = { ...coordinator, jobRunner: disabledRunner } as unknown as CloudCoordinator;
    let sawProposeToolWhenDisabled = false;
    const disabledWorkspace = new BackgroundWorkspace(disabledCoordinator, {
      moduleAuthoring: 'disabled',
      inference: createStubInference({
        model: 'scripted',
        run: async input => {
          sawProposeToolWhenDisabled = Boolean(input.tools?.find(t => t.definition.function.name === 'module_propose'));
          return reply('Authoring disabled, existing private collection still works.');
        },
      }),
    });
    disabledWorkspace.start();
    try {
      const disabledTurn = disabledWorkspace.submit(
        owner,
        'assistant.turn',
        {
          text: 'Create another private collection',
          conversationKey: 'disabled-authoring-conv-3',
          allowModuleAuthoring: true,
        },
        'disabled-turn-3',
      );
      await until(() => ledger.get(owner, disabledTurn.id).status === 'succeeded', 'disabled authoring turn');
      assert.equal(
        sawProposeToolWhenDisabled,
        false,
        'kill switch hides module_propose even when allowModuleAuthoring is true',
      );
      // Existing private collection remains readable and writable while kill switch is active!
      const stillReadable = await disabledWorkspace.capture.records(owner, rereadBundle.definition.module, 'release');
      assert.equal(stillReadable.length, openWeightFixture.release.length);
    } finally {
      await disabledRunner.close();
    }
  } finally {
    await env.cleanup();
  }
});

test('module proposal cancel prevents further work and use_existing switches cleanly to an existing collection', async () => {
  let resumedWithExistingUri = '';
  const inference = createStubInference({
    model: 'scripted',
    run: async input => {
      const resumeSummary = input.resumeContext?.settlementSummary ?? '';
      if (resumeSummary.includes('existing collection')) {
        resumedWithExistingUri = resumeSummary;
        return reply('Switched to your existing Bookmarks collection.');
      }
      const propose = input.tools!.find(t => t.definition.function.name === 'module_propose')!;
      await propose.execute(
        {
          draft: createTelescopeObservationsDraft(),
          whyExistingFallShort: 'Bookmarks do not store celestial magnitudes or seeing.',
          alternatives: [
            {
              module: 'https://enbox.id/modules/bookmarks/v1',
              label: 'Bookmarks',
              whyInsufficient: 'Only keeps URLs.',
              lostInformation: ['magnitude', 'exposure time'],
            },
          ],
        },
        { signal: new AbortController().signal, callId: 'propose-telescope' },
      );
      return reply('Proposed Telescope observations.');
    },
  });

  const env = await createWorkspaceTestEnv({
    prefix: 'proposal-cancel',
    startWithoutStock: true,
    dwnMode: 'worker-runtime',
    autoSeal: false,
    pollMs: 15,
    inference,
    workspace: { moduleAuthoring: 'enabled' },
  });
  const { owner, ledger, workspace, sealSession } = env;

  try {
    await sealSession([], ['read', 'write'], { includeModuleRequests: true });
    workspace.start();

    // A. Cancel flow prevents additional work.
    const cancelTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Create a private telescope log',
        conversationKey: 'cancel-telescope-conv-1',
      },
      'cancel-turn-1',
    );
    await until(() => ledger.get(owner, cancelTurn.id).status === 'waiting_review', 'cancel turn wait');
    const p1 = jobModuleProposal(ledger.get(owner, cancelTurn.id))!;
    const cancelled = await workspace.decideModuleProposal(owner, cancelTurn.id, {
      proposalId: p1.proposalId,
      revision: p1.revision,
      proposalHash: p1.proposalHash,
      contractHash: p1.contractHash,
      action: 'cancel',
    });
    assert.equal(cancelled.status, 'cancelled');
    await assert.rejects(
      () =>
        workspace.decideModuleProposal(owner, cancelTurn.id, {
          proposalId: p1.proposalId,
          revision: p1.revision,
          proposalHash: p1.proposalHash,
          contractHash: p1.contractHash,
          action: 'approve_imported',
          importedBundleHash: p1.contractHash,
        }),
      /changed or was already decided/,
    );

    // B. Use existing flow switches to Bookmarks cleanly without importing a new definition.
    const existingTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'Create a private telescope log',
        conversationKey: 'existing-telescope-conv-2',
      },
      'existing-turn-2',
    );
    await until(() => ledger.get(owner, existingTurn.id).status === 'waiting_review', 'existing turn wait');
    const p2 = jobModuleProposal(ledger.get(owner, existingTurn.id))!;
    await workspace.decideModuleProposal(owner, existingTurn.id, {
      proposalId: p2.proposalId,
      revision: p2.revision,
      proposalHash: p2.proposalHash,
      contractHash: p2.contractHash,
      action: 'use_existing',
      existingModuleUri: 'https://enbox.id/modules/bookmarks/v1',
    });
    await until(
      () => ['succeeded', 'failed'].includes(ledger.get(owner, existingTurn.id).status),
      'use_existing finish',
    );
    assert.equal(ledger.get(owner, existingTurn.id).status, 'succeeded');
    assert.match(resumedWithExistingUri, /https:\/\/enbox\.id\/modules\/bookmarks\/v1/);

    // Cancelled proposals cannot be fetched from getModuleProposal (Finding #2).
    assert.throws(() => workspace.getModuleProposal(owner, cancelTurn.id), /no longer active/);
  } finally {
    await env.cleanup();
  }
});

test('Wave 2 regressions (#2 & #10): reserve_import blocks stale tab writes, bump_version recovers URI conflict, single pending proposal per turn, and checkpoint rehydration after wallet wait', async () => {
  let secondCallResult: Record<string, unknown> | undefined;
  let replayCallResult: Record<string, unknown> | undefined;
  let inferenceCallsForRehydrate = 0;

  const inference = createStubInference({
    model: 'scripted',
    run: async input => {
      const last = input.messages.at(-1)?.content ?? '';
      const propose = input.tools!.find(t => t.definition.function.name === 'module_propose')!;
      if (last.includes('TWO_CALLS_SAME_TURN')) {
        await propose.execute(
          {
            draft: createTelescopeObservationsDraft(),
            whyExistingFallShort: 'Need astronomy observations.',
            alternatives: [
              {
                module: 'https://enbox.id/modules/bookmarks/v1',
                label: 'Bookmarks',
                whyInsufficient: 'Links only.',
                lostInformation: ['seeing'],
              },
            ],
          },
          { signal: new AbortController().signal, callId: 'prop-tele-1' },
        );
        const diff = await propose.execute(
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
          { signal: new AbortController().signal, callId: 'prop-models-2' },
        );
        secondCallResult = diff.result as Record<string, unknown>;
        const replay = await propose.execute(
          {
            draft: createTelescopeObservationsDraft(),
            whyExistingFallShort: 'Need astronomy observations.',
            alternatives: [
              {
                module: 'https://enbox.id/modules/bookmarks/v1',
                label: 'Bookmarks',
                whyInsufficient: 'Links only.',
                lostInformation: ['seeing'],
              },
            ],
          },
          { signal: new AbortController().signal, callId: 'prop-tele-replay' },
        );
        replayCallResult = replay.result as Record<string, unknown>;
        return reply('Proposed Telescope observations.');
      }
      if (last.includes('INTERVENING_WALLET_WAIT')) {
        inferenceCallsForRehydrate += 1;
        // Trigger both a wallet read wait on bookmarks AND a module proposal in the same turn!
        const readTool = input.tools!.find(t => t.definition.function.name === 'module_records')!;
        await readTool.execute(
          { module: 'https://enbox.id/modules/bookmarks/v1', path: 'bookmark' },
          { signal: new AbortController().signal, callId: 'read-bm' },
        );
        await propose.execute(
          {
            draft: createOpenWeightModelsDraft(),
            whyExistingFallShort: 'Need an open-weight AI model catalog.',
            alternatives: [
              {
                module: 'https://enbox.id/modules/bookmarks/v1',
                label: 'Bookmarks',
                whyInsufficient: 'Links only.',
                lostInformation: ['benchmarks'],
              },
            ],
          },
          { signal: new AbortController().signal, callId: 'prop-models-wait' },
        );
        return reply('Need permission and proposal review.');
      }
      return reply('Done.');
    },
  });

  const env = await createWorkspaceTestEnv({
    prefix: 'wave2-lifecycle',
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

    // 1. Finding #10a: Two different module_propose calls in one turn keep the first proposal intact and hashes consistent!
    const twoTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'TWO_CALLS_SAME_TURN Create a private telescope log',
        conversationKey: 'wave2-two-calls-conv-1',
      },
      'wave2-two-1',
    );
    await until(() => ledger.get(owner, twoTurn.id).status === 'waiting_review', 'two-calls wait');
    assert.equal(secondCallResult?.status, 'proposal_already_pending');
    assert.equal(replayCallResult?.status, 'waiting_review');
    const shown = jobModuleProposal(ledger.get(owner, twoTurn.id))!;
    const detail = workspace.getModuleProposal(owner, twoTurn.id);
    assert.equal(shown.title, 'Telescope observations');
    assert.equal(shown.proposalHash, detail.proposalHash);
    assert.equal(shown.contractHash, detail.contractHash);

    // 2. Finding #2: Stale Tab A vs Tab B reservation, edit serialization, and bump_version conflict recovery!
    const tabADetailV1 = workspace.getModuleProposal(owner, twoTurn.id);
    // Tab B edits to revision 2 (adds optional field).
    const editedDraft = {
      ...tabADetailV1.draft,
      title: 'Telescope observation log',
      types: tabADetailV1.draft.types.map(t =>
        t.name === 'target'
          ? {
              ...t,
              fields: [
                ...t.fields,
                { name: 'notes', kind: 'text' as const, maxLength: 500, description: 'Observing notes' },
              ],
            }
          : t,
      ),
    };
    const rev2Job = await workspace.decideModuleProposal(owner, twoTurn.id, {
      proposalId: shown.proposalId,
      revision: 1,
      proposalHash: shown.proposalHash,
      contractHash: shown.contractHash,
      action: 'edit',
      draft: editedDraft,
    });
    const p2 = jobModuleProposal(rev2Job)!;
    assert.equal(p2.revision, 2);

    // Tab A tries to reserve rev 1 -> rejected with 409 PROPOSAL_STALE BEFORE touching browserProtocols.import!
    await assert.rejects(
      () =>
        workspace.decideModuleProposal(owner, twoTurn.id, {
          proposalId: tabADetailV1.proposal.proposalId,
          revision: 1,
          proposalHash: tabADetailV1.proposalHash,
          contractHash: tabADetailV1.contractHash,
          action: 'reserve_import',
        }),
      /changed or was already decided/,
    );

    // Tab B reserves rev 2 -> transitions to 'importing' and blocks concurrent edits/cancellations!
    const reservedJob = await workspace.decideModuleProposal(owner, twoTurn.id, {
      proposalId: p2.proposalId,
      revision: 2,
      proposalHash: p2.proposalHash,
      contractHash: p2.contractHash,
      action: 'reserve_import',
    });
    assert.equal(jobModuleProposal(reservedJob)?.status, 'importing');
    await assert.rejects(
      () =>
        workspace.decideModuleProposal(owner, twoTurn.id, {
          proposalId: p2.proposalId,
          revision: 2,
          proposalHash: p2.proposalHash,
          contractHash: p2.contractHash,
          action: 'cancel',
        }),
      /already in progress/,
    );
    // Reloaded tab can re-reserve idempotently to resume!
    const reReserved = await workspace.decideModuleProposal(owner, twoTurn.id, {
      proposalId: p2.proposalId,
      revision: 2,
      proposalHash: p2.proposalHash,
      contractHash: p2.contractHash,
      action: 'reserve_import',
    });
    assert.equal(jobModuleProposal(reReserved)?.status, 'importing');

    // Simulate a pre-existing conflicting entry already at v1 in the browser -> bump_version allocates v2 cleanly!
    const browser = new BrowserProtocolService({
      getEnbox: async () => (await f.acquire()).enbox,
      authorizeProtocol: bundle => f.approveModule(bundle),
      validateSchema: validateImportedSchema,
    });
    await browser.import(tabADetailV1.bundle); // v1 occupied by rev 1!
    const bumpedJob = await workspace.decideModuleProposal(owner, twoTurn.id, {
      proposalId: p2.proposalId,
      revision: 2,
      proposalHash: p2.proposalHash,
      contractHash: p2.contractHash,
      action: 'bump_version',
    });
    const p3 = jobModuleProposal(bumpedJob)!;
    assert.equal(p3.revision, 3);
    assert.match(p3.moduleUri, /\/v2$/);
    assert.equal(p3.status, 'pending');
    const detailV2Uri = workspace.getModuleProposal(owner, twoTurn.id);
    await workspace.decideModuleProposal(owner, twoTurn.id, {
      proposalId: p3.proposalId,
      revision: 3,
      proposalHash: p3.proposalHash,
      contractHash: p3.contractHash,
      action: 'reserve_import',
    });
    await browser.import(detailV2Uri.bundle);
    const v2Hash = createHash('sha256')
      .update(moduleFingerprintSource(await browser.bundle(detailV2Uri.bundle.definition.module)))
      .digest('hex');
    assert.equal(v2Hash, detailV2Uri.contractHash);
    // Original v1 definition remains completely intact and untouched!
    assert.equal(
      (await browser.bundle(tabADetailV1.bundle.definition.module)).definition.module,
      tabADetailV1.bundle.definition.module,
    );
    const approvedV2 = await workspace.decideModuleProposal(owner, twoTurn.id, {
      proposalId: p3.proposalId,
      revision: 3,
      proposalHash: p3.proposalHash,
      contractHash: p3.contractHash,
      action: 'approve_imported',
      importedBundleHash: v2Hash,
    });
    assert.equal(approvedV2.status, 'waiting_permission');

    // 3. Finding #10b: Intervening wallet permission wait + module proposal in the same turn rehydrates proposal from checkpoint!
    const waitTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'INTERVENING_WALLET_WAIT Check bookmarks and catalog open-weight AI models by benchmark and hardware requirements',
        conversationKey: 'wave2-rehydrate-conv-2',
      },
      'wave2-rehydrate-1',
    );
    await until(
      () => ['waiting_permission', 'waiting_review', 'failed'].includes(ledger.get(owner, waitTurn.id).status),
      'intervening wallet wait',
    );
    assert.equal(ledger.get(owner, waitTurn.id).status, 'waiting_permission');
    assert.equal(inferenceCallsForRehydrate, 1);
    const bookmarksBundle = (await import('@briand/shared/module-directory')).findModule('bookmarks')!.bundle;
    await f.approveModule(bookmarksBundle);
    await sealSession([bookmarksBundle]);
    await workspace.authorizeJob(owner, waitTurn.id, [bookmarksBundle.definition.module], 'write');
    await until(() => ledger.get(owner, waitTurn.id).status === 'waiting_review', 'rehydrated proposal wait');
    assert.equal(ledger.get(owner, waitTurn.id).error?.code, MODULE_PROPOSAL_WAIT_CODE);
    assert.equal(inferenceCallsForRehydrate, 1, 'rehydrated directly from checkpoint without re-running inference');
    const rehydrated = jobModuleProposal(ledger.get(owner, waitTurn.id))!;
    const cancelledRehydrated = await workspace.decideModuleProposal(owner, waitTurn.id, {
      proposalId: rehydrated.proposalId,
      revision: rehydrated.revision,
      proposalHash: rehydrated.proposalHash,
      contractHash: rehydrated.contractHash,
      action: 'cancel',
    });
    assert.equal(cancelledRehydrated.status, 'cancelled');
  } finally {
    await env.cleanup();
  }
});

test('Wave 3 regressions (#1, #6, #12): partial dismissal blocks dependents, invalid/cross-release staged rows rejected pre-review, automatic policy cannot bypass first batch, full dismissal reports 0 saved, and staged markers redacted from traces/previews', async () => {
  let badStagedResult: Record<string, unknown> | undefined;
  let finishingPromptPartial = '';
  let finishingPromptAllDismissed = '';

  const SECRET_MARKER = 'UNIQUE_STAGED_MARKER_9917';
  const draftWithMarker = createOpenWeightModelsDraft();
  draftWithMarker.types[0].fields[1].example = SECRET_MARKER;

  const inference = createStubInference({
    model: 'scripted',
    run: async input => {
      const last = input.messages.at(-1)?.content ?? '';
      if (input.research === false) {
        const resumeSummary = input.resumeContext?.settlementSummary ?? '';
        if (resumeSummary.includes('NO initial records were saved')) finishingPromptAllDismissed = resumeSummary;
        else finishingPromptPartial = resumeSummary;
        return reply('Reported verified outcome.');
      }
      const propose = input.tools!.find(t => t.definition.function.name === 'module_propose')!;
      if (last.includes('PARTIAL_DISMISS_FLOW')) {
        // 1a. First attempt includes contradictory cross-release benchmark AND missing source -> rejected BEFORE review!
        const badFixture = structuredClone(openWeightFixture);
        badFixture.benchmark[1].artifactId = badFixture.artifact[0].artifactId;
        delete badFixture.release[0].source;
        const badRes = await propose.execute(
          {
            draft: draftWithMarker,
            whyExistingFallShort: 'Need model catalog.',
            alternatives: [
              {
                module: 'https://enbox.id/modules/bookmarks/v1',
                label: 'Bookmarks',
                whyInsufficient: 'Links only.',
                lostInformation: ['benchmarks'],
              },
            ],
            stagedRows: badFixture,
          },
          { signal: new AbortController().signal, callId: 'bad-staged' },
        );
        badStagedResult = badRes.result as Record<string, unknown>;

        // 1b. Second attempt passes clean valid 10-row fixture (with SECRET_MARKER in release name to test trace redaction!).
        const cleanFixture = structuredClone(openWeightFixture);
        cleanFixture.release[0].name = `${String(cleanFixture.release[0].name)} ${SECRET_MARKER}`;
        await propose.execute(
          {
            draft: draftWithMarker,
            whyExistingFallShort: 'Need model catalog.',
            alternatives: [
              {
                module: 'https://enbox.id/modules/bookmarks/v1',
                label: 'Bookmarks',
                whyInsufficient: 'Links only.',
                lostInformation: ['benchmarks'],
              },
            ],
            stagedRows: cleanFixture,
          },
          { signal: new AbortController().signal, callId: 'good-staged' },
        );
        return reply('Proposed models catalog.');
      }
      if (last.includes('ALL_DISMISS_FLOW')) {
        await propose.execute(
          {
            draft: createTelescopeObservationsDraft(),
            whyExistingFallShort: 'Need telescope log.',
            alternatives: [
              {
                module: 'https://enbox.id/modules/bookmarks/v1',
                label: 'Bookmarks',
                whyInsufficient: 'Links only.',
                lostInformation: ['seeing'],
              },
            ],
            stagedRows: {
              target: [
                {
                  targetId: 'M42',
                  name: `Orion Nebula ${SECRET_MARKER}`,
                  objectClass: 'nebula',
                  constellation: 'Orion',
                  source: { kind: 'import', uri: 'https://example.org/m42', observedAt: '2026-10-15T12:00:00Z' },
                },
              ],
            },
          },
          { signal: new AbortController().signal, callId: 'tele-dismiss' },
        );
        return reply('Proposed telescope log.');
      }
      return reply('Done.');
    },
  });

  const env = await createWorkspaceTestEnv({
    prefix: 'wave3-ingestion',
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

    // Finding #12: sanitizeToolArgsForTrace strips raw stagedRows & examples from traces!
    const sanitizedArgs = sanitizeToolArgsForTrace('module_propose', {
      draft: draftWithMarker,
      whyExistingFallShort: 'Need models',
      stagedRows: { release: [{ releaseId: 'r1', name: SECRET_MARKER }] },
    });
    assert.ok(
      !JSON.stringify(sanitizedArgs).includes(SECRET_MARKER),
      'trace sanitizer strips secret staged row marker',
    );
    assert.deepEqual((sanitizedArgs.stagedRowSummary as { total: number }).total, 1);

    // 1. Submit PARTIAL_DISMISS_FLOW!
    const turn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'PARTIAL_DISMISS_FLOW Create an open-weight models catalog',
        conversationKey: 'wave3-partial-conv-0001',
      },
      'wave3-partial-1',
    );
    await until(() => ledger.get(owner, turn.id).status === 'waiting_review', 'partial proposal wait');
    assert.equal(
      badStagedResult?.status,
      'invalid_draft',
      'contradictory cross-release & missing-source staged rows rejected before review',
    );

    // Finding #12b: synthetic preview rows on the review card NEVER echo SECRET_MARKER from field.example!
    const p1 = jobModuleProposal(ledger.get(owner, turn.id))!;
    assert.ok(
      !JSON.stringify(p1).includes(SECRET_MARKER),
      'review card synthetic preview does not echo supplied example or staged marker',
    );

    // Finding #1c: Editing draft (removing `family`) prunes stale `family` cleanly from stagedRows!
    const detail1 = workspace.getModuleProposal(owner, turn.id);
    const withoutFamily = {
      ...detail1.draft,
      types: detail1.draft.types.map(t =>
        t.name === 'release' ? { ...t, fields: t.fields.filter(fld => fld.name !== 'family') } : t,
      ),
    };
    const edited = await workspace.decideModuleProposal(owner, turn.id, {
      proposalId: p1.proposalId,
      revision: p1.revision,
      proposalHash: p1.proposalHash,
      contractHash: p1.contractHash,
      action: 'edit',
      draft: withoutFamily,
    });
    const p2 = jobModuleProposal(edited)!;
    assert.equal(p2.stagedRowCount, 10, 'pruned optional column keeps all 10 valid staged rows');

    // Reserve, import, authorize, AND intentionally set policy to 'automatic' BEFORE resuming (Finding #6a)!
    const detail2 = workspace.getModuleProposal(owner, turn.id);
    await workspace.decideModuleProposal(owner, turn.id, {
      proposalId: p2.proposalId,
      revision: p2.revision,
      proposalHash: p2.proposalHash,
      contractHash: p2.contractHash,
      action: 'reserve_import',
    });
    const browser = new BrowserProtocolService({
      getEnbox: async () => (await f.acquire()).enbox,
      authorizeProtocol: bundle => f.approveModule(bundle),
      validateSchema: validateImportedSchema,
    });
    const imp = await browser.import(detail2.bundle);
    const reread = await browser.bundle(detail2.bundle.definition.module);
    const rereadHash = createHash('sha256').update(moduleFingerprintSource(reread)).digest('hex');
    await workspace.decideModuleProposal(owner, turn.id, {
      proposalId: p2.proposalId,
      revision: p2.revision,
      proposalHash: p2.proposalHash,
      contractHash: p2.contractHash,
      action: 'approve_imported',
      importedBundleHash: rereadHash,
    });
    await browser.authorize(imp.id);
    await sealSession([reread]);
    // Enable automatic policy BEFORE resuming -> first batch MUST STILL pause for explicit confirmation!
    await workspace.setPolicy(owner, reread.definition.module, 'automatic', 'auto-before-first-batch');
    await workspace.authorizeJob(owner, turn.id, [reread.definition.module], 'write');

    // Layer 0 (release): dismiss release[0] (4B), approve release[1] (8B)!
    await until(
      () => ledger.get(owner, turn.id).status === 'waiting_review',
      'layer 0 release confirmation despite automatic policy',
    );
    const relReviews = (await workspace.reviews(owner)).filter(r => r.jobId === turn.id && r.status === 'pending');
    assert.equal(relReviews.length, 2);
    assert.ok(
      relReviews.every(r => !('family' in r.candidate.data)),
      'removed family column was pruned from staged rows',
    );
    const dismissedReleaseId = String(openWeightFixture.release[0].releaseId);
    await workspace.decideReviews(
      owner,
      relReviews.map(r => ({
        reviewId: r.reviewId,
        verdict:
          String(r.candidate.data.releaseId) === dismissedReleaseId ? ('dismissed' as const) : ('approved' as const),
        data: r.candidate.data,
      })),
      'partial-dismiss-release-0',
    );

    // Approve all remaining layers (artifact, benchmark, runtime, ranking): ONLY release[1]'s dependents should ever appear!
    for (let step = 0; step < 6; step++) {
      await until(
        () => ['waiting_review', 'succeeded', 'failed'].includes(ledger.get(owner, turn.id).status),
        `partial layer ${step + 1}`,
      );
      const curr = ledger.get(owner, turn.id);
      if (curr.status !== 'waiting_review') break;
      const pending = (await workspace.reviews(owner)).filter(r => r.jobId === turn.id && r.status === 'pending');
      assert.equal(
        pending.length,
        1,
        `only the surviving release's dependent row should be staged at step ${step + 1}`,
      );
      await workspace.decideReviews(
        owner,
        pending.map(r => ({ reviewId: r.reviewId, verdict: 'approved' as const, data: r.candidate.data })),
        `approve-surviving-layer-${step + 1}`,
      );
    }

    assert.equal(ledger.get(owner, turn.id).status, 'succeeded', `${ledger.get(owner, turn.id).error?.message}`);
    // Verify decrypted DWN: EXACTLY 1 release, 1 artifact, 1 benchmark, 1 runtime, 1 ranking — ZERO orphans for dismissed release[0]!
    for (const typeName of ['release', 'artifact', 'benchmark', 'runtime', 'ranking']) {
      const rows = await workspace.capture.records(owner, reread.definition.module, typeName);
      assert.equal(rows.length, 1, `expected exactly 1 ${typeName} (dismissed branch blocked)`);
    }
    assert.match(finishingPromptPartial, /5 saved.*1 dismissed.*4 blocked/);

    // 2. Finding #6b: Full dismissal saves 0 records and NEVER tells model records were saved!
    const dismissTurn = workspace.submit(
      owner,
      'assistant.turn',
      {
        text: 'ALL_DISMISS_FLOW Create a telescope observations collection',
        conversationKey: 'wave3-dismiss-conv-0002',
      },
      'wave3-dismiss-1',
    );
    await until(() => ledger.get(owner, dismissTurn.id).status === 'waiting_review', 'dismiss proposal wait');
    const dp = jobModuleProposal(ledger.get(owner, dismissTurn.id))!;
    const dDetail = workspace.getModuleProposal(owner, dismissTurn.id);
    await workspace.decideModuleProposal(owner, dismissTurn.id, {
      proposalId: dp.proposalId,
      revision: dp.revision,
      proposalHash: dp.proposalHash,
      contractHash: dp.contractHash,
      action: 'reserve_import',
    });
    const dImp = await browser.import(dDetail.bundle);
    const dReread = await browser.bundle(dDetail.bundle.definition.module);
    const dHash = createHash('sha256').update(moduleFingerprintSource(dReread)).digest('hex');
    await workspace.decideModuleProposal(owner, dismissTurn.id, {
      proposalId: dp.proposalId,
      revision: dp.revision,
      proposalHash: dp.proposalHash,
      contractHash: dp.contractHash,
      action: 'approve_imported',
      importedBundleHash: dHash,
    });
    await browser.authorize(dImp.id);
    await sealSession([reread, dReread]);
    await workspace.authorizeJob(owner, dismissTurn.id, [dReread.definition.module], 'write');

    await until(() => ledger.get(owner, dismissTurn.id).status === 'waiting_review', 'all-dismiss first batch review');
    const dReviews = (await workspace.reviews(owner)).filter(r => r.jobId === dismissTurn.id && r.status === 'pending');
    assert.equal(dReviews.length, 1);
    await workspace.decideReviews(
      owner,
      [{ reviewId: dReviews[0].reviewId, verdict: 'dismissed' }],
      'dismiss-all-telescope',
    );
    await until(() => ['succeeded', 'failed'].includes(ledger.get(owner, dismissTurn.id).status), 'all-dismiss finish');
    assert.equal(ledger.get(owner, dismissTurn.id).status, 'succeeded');
    assert.equal((await workspace.capture.records(owner, dReread.definition.module, 'target')).length, 0);
    assert.match(finishingPromptAllDismissed, /NO initial records were saved/);
    // Unused staged marker cleared from completed job result AND checkpoint!
    assert.ok(!JSON.stringify(ledger.get(owner, dismissTurn.id).result).includes(SECRET_MARKER));
    assert.equal(ledger.getModuleProposalCheckpoint(owner, dismissTurn.id).proposal?.stagedRows, undefined);
  } finally {
    await env.cleanup();
  }
});
