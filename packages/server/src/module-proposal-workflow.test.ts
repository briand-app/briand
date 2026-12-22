import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { sealDelegatedSessionForMachine } from '@briand/shared/capability-contract';
import { moduleFingerprintSource } from '@briand/shared/module-directory';
import { MODULE_PROPOSAL_WAIT_CODE, jobModuleProposal } from '@briand/shared/module-proposal';
import { BriandProtocol } from '@briand/shared/protocol';
import { BACKGROUND_CONTEXT_ID } from '@briand/shared/workspace-protocol';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { BrowserProtocolService } from '@briand/web/browser-protocols';
import { BackgroundJobLedger } from './background-jobs.js';
import { BackgroundJobRunner } from './background-job-runner.js';
import { BackgroundWorkspace } from './background-workspace.js';
import { createBackgroundRouter } from './background-routes.js';
import type { CloudCoordinator } from './cloud-coordinator.js';
import {
  OpenRouterClient,
  sanitizeToolArgsForTrace,
  sanitizeToolResultForTrace,
  type InferenceProvider,
} from './inference.js';
import { MemoryMcpServer, createDefaultLocalConnectorEntry } from './mcp/mcp-server.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import { validateImportedSchema } from './schema-validation.js';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';
import { currentUsageScope } from './usage-meter.js';
import { WorkerMachineRuntime } from './worker-machine-runtime.js';
import {
  createOpenWeightModelsDraft,
  createTelescopeObservationsDraft,
} from './test-support/module-authoring-fixtures.js';

const openWeightFixture: Record<string, Record<string, unknown>[]> = JSON.parse(
  readFileSync(new URL('../../modules/examples/open-weight-models.fixture.json', import.meta.url), 'utf8'),
);

const reply = (content: string) => ({
  content,
  reasoningDetails: [],
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  subagents: [],
  model: 'scripted',
  durationMs: 1,
  generationIds: [],
  finishReason: 'stop' as const,
  toolRuns: [],
  actions: [],
});

async function until(check: () => boolean, explain: string, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${explain}`);
}

test('resumable private module proposal: opt-in gate, 1-repair compile, CAS edit/diff, SDK import, idempotent ack, wallet authorize, explicit first-batch save, undo, and second-wallet/MCP isolation', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const runtime = new WorkerMachineRuntime({
    ownerDid: owner,
    machineId: 'proposal-workflow-machine',
    dataDir: join(f.dir, 'worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'jobs.sqlite'),
    secret: 'module-proposal-workflow-test-secret-0123456789',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 15 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: Parameters<WorkerMachineRuntime['executeBackgroundData']>[0],
      opts?: { expiresAt?: () => number },
    ) => runtime.executeBackgroundData(req, opts?.expiresAt?.() ?? Date.now() + 60_000),
  } as unknown as CloudCoordinator;

  let generation = 0;
  const sealSession = async (extraBundles: ProtocolBundle[] = [], permissions: string[] = ['read', 'write']) => {
    generation += 1;
    const moduleRequests = [
      { module: BriandProtocol.definition, permissions: ['read', 'write', 'delete'] },
      ...extraBundles.map(b => ({ module: b.definition, permissions })),
    ];
    const session = {
      ownerDid: owner,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: generation,
      machineId: runtime.machineId,
    };
    const envelope = await sealDelegatedSessionForMachine({
      ...session,
      machinePublicKeyJwk: (await runtime.getPublicKeys()).enclavePublicKeyJwk,
      sessionPayload: { ...f.sessionPayload, moduleRequests },
    });
    await runtime.storeDelegatedReadSession({ ...session, allowedProtocols: f.allowedModules, envelope });
  };

  let sawProposeToolWithoutOptIn = false;
  let invalidRepairResult: Record<string, unknown> | undefined;
  let validProposeResult: Record<string, unknown> | undefined;
  let finishingPromptSawComparisonOffer = false;
  let reuseAttemptResult: Record<string, unknown> | undefined;

  const inference: InferenceProvider = {
    model: 'scripted',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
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
  };

  const workspace = new BackgroundWorkspace(coordinator, { inference, moduleAuthoring: 'opt-in' });
  const directoryEvents: string[] = [];
  workspace.listingChanges.add((evtOwner, topic) => {
    if (topic === 'directory') directoryEvents.push(evtOwner);
  });

  try {
    await sealSession();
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
      inference: {
        model: 'scripted',
        generate: async () => ({
          content: '{"modules":[]}',
          reasoningDetails: [],
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          finishReason: 'stop',
        }),
        run: async input => {
          sawProposeToolWhenDisabled = Boolean(input.tools?.find(t => t.definition.function.name === 'module_propose'));
          return reply('Authoring disabled, existing private collection still works.');
        },
      },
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
    await runner.close();
    ledger.close();
    await runtime.close();
    await f.close();
  }
});

test('module proposal cancel prevents further work and use_existing switches cleanly to an existing collection', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const runtime = new WorkerMachineRuntime({
    ownerDid: owner,
    machineId: 'proposal-cancel-machine',
    dataDir: join(f.dir, 'worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'jobs.sqlite'),
    secret: 'module-proposal-cancel-test-secret-0123456789',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 15 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: Parameters<WorkerMachineRuntime['executeBackgroundData']>[0],
      opts?: { expiresAt?: () => number },
    ) => runtime.executeBackgroundData(req, opts?.expiresAt?.() ?? Date.now() + 60_000),
  } as unknown as CloudCoordinator;

  let resumedWithExistingUri = '';
  const inference: InferenceProvider = {
    model: 'scripted',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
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
  };

  const workspace = new BackgroundWorkspace(coordinator, { inference, moduleAuthoring: 'enabled' });
  try {
    const session = {
      ownerDid: owner,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 1,
      machineId: runtime.machineId,
    };
    const envelope = await sealDelegatedSessionForMachine({
      ...session,
      machinePublicKeyJwk: (await runtime.getPublicKeys()).enclavePublicKeyJwk,
      sessionPayload: {
        ...f.sessionPayload,
        moduleRequests: [{ module: BriandProtocol.definition, permissions: ['read', 'write'] }],
      },
    });
    await runtime.storeDelegatedReadSession({ ...session, allowedProtocols: f.allowedModules, envelope });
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
    await runner.close();
    ledger.close();
    await runtime.close();
    await f.close();
  }
});

test('Wave 2 regressions (#2 & #10): reserve_import blocks stale tab writes, bump_version recovers URI conflict, single pending proposal per turn, and checkpoint rehydration after wallet wait', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const runtime = new WorkerMachineRuntime({
    ownerDid: owner,
    machineId: 'wave2-lifecycle-machine',
    dataDir: join(f.dir, 'worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'jobs.sqlite'),
    secret: 'wave2-lifecycle-test-secret-0123456789',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 15 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: Parameters<WorkerMachineRuntime['executeBackgroundData']>[0],
      opts?: { expiresAt?: () => number },
    ) => runtime.executeBackgroundData(req, opts?.expiresAt?.() ?? Date.now() + 60_000),
  } as unknown as CloudCoordinator;

  let secondCallResult: Record<string, unknown> | undefined;
  let replayCallResult: Record<string, unknown> | undefined;
  let inferenceCallsForRehydrate = 0;

  const inference: InferenceProvider = {
    model: 'scripted',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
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
  };

  const workspace = new BackgroundWorkspace(coordinator, { inference, moduleAuthoring: 'enabled' });
  let generation = 0;
  const sealSession = async (extra: ProtocolBundle[] = []) => {
    generation += 1;
    const moduleRequests = [
      { module: BriandProtocol.definition, permissions: ['read', 'write'] },
      ...extra.map(b => ({ module: b.definition, permissions: ['read', 'write'] })),
    ];
    const session = {
      ownerDid: owner,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: generation,
      machineId: runtime.machineId,
    };
    const envelope = await sealDelegatedSessionForMachine({
      ...session,
      machinePublicKeyJwk: (await runtime.getPublicKeys()).enclavePublicKeyJwk,
      sessionPayload: { ...f.sessionPayload, moduleRequests },
    });
    await runtime.storeDelegatedReadSession({ ...session, allowedProtocols: f.allowedModules, envelope });
  };

  try {
    await sealSession();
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
    await runner.close();
    ledger.close();
    await runtime.close();
    await f.close();
  }
});

test('Wave 3 regressions (#1, #6, #12): partial dismissal blocks dependents, invalid/cross-release staged rows rejected pre-review, automatic policy cannot bypass first batch, full dismissal reports 0 saved, and staged markers redacted from traces/previews', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const runtime = new WorkerMachineRuntime({
    ownerDid: owner,
    machineId: 'wave3-ingestion-machine',
    dataDir: join(f.dir, 'worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'jobs.sqlite'),
    secret: 'wave3-ingestion-test-secret-0123456789',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 15 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: Parameters<WorkerMachineRuntime['executeBackgroundData']>[0],
      opts?: { expiresAt?: () => number },
    ) => runtime.executeBackgroundData(req, opts?.expiresAt?.() ?? Date.now() + 60_000),
  } as unknown as CloudCoordinator;

  let badStagedResult: Record<string, unknown> | undefined;
  let finishingPromptPartial = '';
  let finishingPromptAllDismissed = '';

  const SECRET_MARKER = 'UNIQUE_STAGED_MARKER_9917';
  const draftWithMarker = createOpenWeightModelsDraft();
  draftWithMarker.types[0].fields[1].example = SECRET_MARKER;

  const inference: InferenceProvider = {
    model: 'scripted',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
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
  };

  const workspace = new BackgroundWorkspace(coordinator, { inference, moduleAuthoring: 'enabled' });
  let generation = 0;
  const sealSession = async (extra: ProtocolBundle[] = []) => {
    generation += 1;
    const moduleRequests = [
      { module: BriandProtocol.definition, permissions: ['read', 'write'] },
      ...extra.map(b => ({ module: b.definition, permissions: ['read', 'write'] })),
    ];
    const session = {
      ownerDid: owner,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: generation,
      machineId: runtime.machineId,
    };
    const envelope = await sealDelegatedSessionForMachine({
      ...session,
      machinePublicKeyJwk: (await runtime.getPublicKeys()).enclavePublicKeyJwk,
      sessionPayload: { ...f.sessionPayload, moduleRequests },
    });
    await runtime.storeDelegatedReadSession({ ...session, allowedProtocols: f.allowedModules, envelope });
  };

  try {
    await sealSession();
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
    await runner.close();
    ledger.close();
    await runtime.close();
    await f.close();
  }
});

test('Finding #9: assistant.turn accepts literal catalog/catalogue prompts, refuses no-save/view/missing-grant built-ins, allows unrelated private imports sharing generic id, hard-caps at 1 repair, and sends nested module_propose schema', async () => {
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const runtime = new WorkerMachineRuntime({
    ownerDid: owner,
    machineId: 'finding9-machine',
    dataDir: join(f.dir, 'worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'jobs.sqlite'),
    secret: 'finding9-secret-0123456789abcdef',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 15 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: Parameters<WorkerMachineRuntime['executeBackgroundData']>[0],
      opts?: { expiresAt?: () => number },
    ) => runtime.executeBackgroundData(req, opts?.expiresAt?.() ?? Date.now() + 60_000),
  } as unknown as CloudCoordinator;

  let generation = 0;
  const sealSession = async (extraBundles: ProtocolBundle[] = []) => {
    generation += 1;
    const moduleRequests = [
      { module: BriandProtocol.definition, permissions: ['read', 'write', 'delete'] },
      ...extraBundles.map(b => ({ module: b.definition, permissions: ['read', 'write'] })),
    ];
    const session = {
      ownerDid: owner,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: generation,
      machineId: runtime.machineId,
    };
    const envelope = await sealDelegatedSessionForMachine({
      ...session,
      machinePublicKeyJwk: (await runtime.getPublicKeys()).enclavePublicKeyJwk,
      sessionPayload: { ...f.sessionPayload, moduleRequests },
    });
    await runtime.storeDelegatedReadSession({ ...session, allowedProtocols: f.allowedModules, envelope });
  };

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

  const inference: InferenceProvider = {
    model: 'scripted',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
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
  };

  const workspace = new BackgroundWorkspace(coordinator, { inference, moduleAuthoring: 'enabled' });
  try {
    await sealSession();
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
    await runner.close();
    ledger.close();
    await runtime.close();
    await f.close();
  }
});

test('Finding #16: ENBOX_MODULE_AUTHORING surfaces all three modes through GET /session while keeping old imports readable when disabled, and edit safety checks carry owner usage scope', async () => {
  const express = (await import('express')).default;
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const runtime = new WorkerMachineRuntime({
    ownerDid: owner,
    machineId: 'finding16-machine',
    dataDir: join(f.dir, 'worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, 'jobs.sqlite'),
    secret: 'finding16-secret-0123456789abcdef',
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 15 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: Parameters<WorkerMachineRuntime['executeBackgroundData']>[0],
      opts?: { expiresAt?: () => number },
    ) => runtime.executeBackgroundData(req, opts?.expiresAt?.() ?? Date.now() + 60_000),
  } as unknown as CloudCoordinator;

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

    const session = {
      ownerDid: owner,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 1,
      machineId: runtime.machineId,
    };
    const envelope = await sealDelegatedSessionForMachine({
      ...session,
      machinePublicKeyJwk: (await runtime.getPublicKeys()).enclavePublicKeyJwk,
      sessionPayload: {
        ...f.sessionPayload,
        moduleRequests: [
          { module: BriandProtocol.definition, permissions: ['read', 'write', 'delete'] },
          { module: compiled.compiled.bundle.definition, permissions: ['read', 'write'] },
        ],
      },
    });
    await runtime.storeDelegatedReadSession({ ...session, allowedProtocols: f.allowedModules, envelope });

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
    const inference: InferenceProvider = {
      model: 'scripted',
      generate: async () => ({
        content: '{"modules":[]}',
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      }),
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
    };

    // 1. Exercise all three ENBOX_MODULE_AUTHORING modes via real HTTP GET /api/background/session!
    for (const mode of ['opt-in', 'enabled', 'disabled'] as const) {
      const ws = new BackgroundWorkspace(coordinator, { inference, safety: stubSafety as any, moduleAuthoring: mode });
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
    const enabledWs = new BackgroundWorkspace(coordinator, {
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
    await runner.close();
    ledger.close();
    await runtime.close();
    await f.close();
  }
});

test('Recheck #1, #2, #6, #7, #9, #10, #12 & Security: review edits/dismissals enforce typed links, 51-row dismissal keeps row 51, transient readback retries, generic cancel blocks during importing, clarify/changed-draft guards, interrupted stream & reopened SQLite checkpoint scrub markers', async () => {
  const { createServer } = await import('node:http');
  const f = await createBackgroundDwnHarness({ startWithoutStock: true });
  const owner = f.owner.did.uri;
  const dbPath = join(f.dir, 'recheck-jobs.sqlite');
  const ledgerSecret = 'recheck-full-secret-0123456789abcd';
  const runtime = new WorkerMachineRuntime({
    ownerDid: owner,
    machineId: 'recheck-workflow-machine',
    dataDir: join(f.dir, 'worker'),
    useBwrap: false,
    dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
  });
  const ledger = new BackgroundJobLedger({ path: dbPath, secret: ledgerSecret });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 15 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (
      _owner: string,
      req: Parameters<WorkerMachineRuntime['executeBackgroundData']>[0],
      opts?: { expiresAt?: () => number },
    ) => runtime.executeBackgroundData(req, opts?.expiresAt?.() ?? Date.now() + 60_000),
  } as unknown as CloudCoordinator;

  let generation = 0;
  const sealSession = async (bundles: ProtocolBundle[]) => {
    generation += 1;
    const moduleRequests = [
      { module: BriandProtocol.definition, permissions: ['read', 'write', 'delete'] },
      ...bundles.map(b => ({ module: b.definition, permissions: ['read', 'write'] })),
    ];
    const session = {
      ownerDid: owner,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: generation,
      machineId: runtime.machineId,
    };
    const envelope = await sealDelegatedSessionForMachine({
      ...session,
      machinePublicKeyJwk: (await runtime.getPublicKeys()).enclavePublicKeyJwk,
      sessionPayload: { ...f.sessionPayload, moduleRequests },
    });
    await runtime.storeDelegatedReadSession({ ...session, allowedProtocols: f.allowedModules, envelope });
  };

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

  const inference: InferenceProvider = {
    model: 'scripted',
    generate: async () => ({
      content: '{"modules":[]}',
      reasoningDetails: [],
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      finishReason: 'stop',
    }),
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
  };

  const workspace = new BackgroundWorkspace(coordinator, { inference, moduleAuthoring: 'enabled' });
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
    await sealSession([]);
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
    await until(() => ledger.get(owner, fiftyOneTurn.id).status === 'waiting_review', '51 proposal wait');
    const { bundle: bundle51, allBundles: bundlesAfter51 } = await approveAndAuthorizeProposal(fiftyOneTurn.id, []);
    await until(() => ledger.get(owner, fiftyOneTurn.id).status === 'waiting_review', '51 chunk 0 review');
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
      await until(() => ['succeeded', 'failed'].includes(ledger.get(owner, fiftyOneTurn.id).status), '51 finish');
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
    await until(() => ledger.get(owner, linkTurn.id).status === 'waiting_review', 'derived proposal wait');
    const { bundle: modelBundle, allBundles: bundlesAfterModel } = await approveAndAuthorizeProposal(
      linkTurn.id,
      bundlesAfter51,
    );
    importedModelUri = modelBundle.definition.module;
    await until(() => ledger.get(owner, linkTurn.id).status === 'waiting_review', 'derived release review');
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
    await until(() => ledger.get(owner, badChatSave.id).status === 'succeeded', 'ordinary bad-link chat turn');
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
    await until(() => ledger.get(owner, renameTurn.id).status === 'waiting_review', 'rename proposal wait');
    const { bundle: vinylBundle, allBundles: bundlesAfterVinyl } = await approveAndAuthorizeProposal(
      renameTurn.id,
      bundlesAfterModel,
    );
    await until(() => ledger.get(owner, renameTurn.id).status === 'waiting_review', 'rename pressing review');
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
    await until(() => ['succeeded', 'failed'].includes(ledger.get(owner, renameTurn.id).status), 'rename turn finish');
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
    await until(() => ledger.get(owner, evolveTurn.id).status === 'waiting_review', 'evolve additive proposal wait');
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
    await until(() => ledger.get(owner, scrubTurn.id).status === 'waiting_review', 'scrub proposal wait');
    await approveAndAuthorizeProposal(scrubTurn.id, bundlesAfterVinyl);
    await until(() => ledger.get(owner, scrubTurn.id).status === 'waiting_review', 'scrub target review');
    const scrubRevs = (await workspace.reviews(owner)).filter(r => r.jobId === scrubTurn.id && r.status === 'pending');
    assert.equal(scrubRevs.length, 1);
    await workspace.decideReviews(
      owner,
      [{ reviewId: scrubRevs[0].reviewId, verdict: 'dismissed' }],
      'recheck-scrub-dismiss',
    );
    await until(() => ledger.get(owner, scrubTurn.id).status === 'succeeded', 'scrub turn finish');

    const reopenedLedger = new BackgroundJobLedger({ path: dbPath, secret: ledgerSecret });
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
    await runner.close();
    ledger.close();
    await runtime.close();
    await f.close();
  }
});
