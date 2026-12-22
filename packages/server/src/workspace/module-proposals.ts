import type { BackgroundJob } from '@briand/shared/background-jobs';
import { compileModuleDraft, verifyCompiledModule } from '@briand/shared/module-compiler';
import { findModule, isPlatformModule, moduleFingerprintSource } from '@briand/shared/module-directory';
import {
  buildModuleProposalSummary,
  MODULE_PROPOSAL_WAIT_CODE,
  type ModuleProposalCheckpoint,
  type ModuleProposalDecisionRequest,
  type ModuleProposalDetailResponse,
} from '@briand/shared/module-proposal';
import { isReservedModule } from '@briand/shared/reserved-modules';
import { buildProposalSafetyContent, validateStagedRowsAgainstCompiled } from '../chat/tools/module-authoring.js';
import { BackgroundJobError } from '../jobs/index.js';
import { validateImportedSchema } from '../schema-validation.js';
import { withUsageScope } from '../usage-meter.js';
import { hashText, type WorkspaceHost } from './types.js';

export function getModuleProposal(host: WorkspaceHost, owner: string, jobId: string): ModuleProposalDetailResponse {
  const { job, proposal } = host.coordinator.jobs.getModuleProposalCheckpoint(owner, jobId);
  if (!proposal) {
    throw new BackgroundJobError('No collection proposal found for this job.', 'PROPOSAL_NOT_FOUND', 404);
  }
  if (job.status === 'cancelled' || proposal.status === 'cancelled' || proposal.status === 'use_existing') {
    throw new BackgroundJobError('This collection proposal is no longer active.', 'PROPOSAL_NOT_ACTIVE', 409);
  }
  return {
    proposal: proposal.summary,
    draft: proposal.draft,
    bundle: proposal.bundle,
    revision: proposal.revision,
    proposalHash: proposal.proposalHash,
    contractHash: proposal.contractHash,
  };
}

export async function decideModuleProposal(
  host: WorkspaceHost,
  owner: string,
  jobId: string,
  decision: ModuleProposalDecisionRequest,
): Promise<BackgroundJob> {
  return host.withModuleAuthoringLock(owner, async () => {
    const { job, proposal } = host.coordinator.jobs.getModuleProposalCheckpoint(owner, jobId);
    if (!proposal) {
      throw new BackgroundJobError('No collection proposal found for this job.', 'PROPOSAL_NOT_FOUND', 404);
    }
    const expected = {
      proposalId: decision.proposalId,
      revision: decision.revision,
      proposalHash: decision.proposalHash,
      contractHash: decision.contractHash,
    };
    if (
      decision.action === 'approve_imported' &&
      proposal.proposalId === expected.proposalId &&
      proposal.revision === expected.revision &&
      proposal.contractHash === expected.contractHash &&
      proposal.status === 'imported' &&
      job.status !== 'cancelled' &&
      job.status !== 'failed'
    ) {
      return job;
    }
    if (
      decision.action === 'reserve_import' &&
      job.status === 'waiting_review' &&
      job.error?.code === MODULE_PROPOSAL_WAIT_CODE &&
      proposal.status === 'importing' &&
      proposal.proposalId === expected.proposalId &&
      proposal.revision === expected.revision &&
      proposal.proposalHash === expected.proposalHash &&
      proposal.contractHash === expected.contractHash
    ) {
      return job;
    }
    const allowedStatuses: ReadonlyArray<ModuleProposalCheckpoint['status']> =
      decision.action === 'reserve_import' ||
      decision.action === 'approve_imported' ||
      decision.action === 'bump_version'
        ? ['pending', 'importing']
        : ['pending'];
    if (
      job.status === 'waiting_review' &&
      job.error?.code === MODULE_PROPOSAL_WAIT_CODE &&
      proposal.status === 'importing' &&
      !allowedStatuses.includes('importing')
    ) {
      throw new BackgroundJobError(
        'An import of this private collection is already in progress. Finish or resume the reserved import before changing it.',
        'PROPOSAL_IMPORT_IN_PROGRESS',
        409,
      );
    }
    if (
      job.status !== 'waiting_review' ||
      job.error?.code !== MODULE_PROPOSAL_WAIT_CODE ||
      !allowedStatuses.includes(proposal.status) ||
      proposal.proposalId !== expected.proposalId ||
      proposal.revision !== expected.revision ||
      proposal.proposalHash !== expected.proposalHash ||
      proposal.contractHash !== expected.contractHash
    ) {
      throw new BackgroundJobError(
        'This collection proposal has changed or was already decided. Reload its current state.',
        'PROPOSAL_STALE',
        409,
      );
    }

    const nowIso = new Date().toISOString();

    if (decision.action === 'reserve_import') {
      const reservedProposal: ModuleProposalCheckpoint = {
        ...proposal,
        status: 'importing',
        reservedAt: nowIso,
        summary: { ...proposal.summary, status: 'importing', updatedAt: nowIso },
        updatedAt: nowIso,
      };
      return host.coordinator.jobs.decideModuleProposal(owner, jobId, expected, {
        nextProposal: reservedProposal,
        nextStatus: 'waiting_review',
        nextStage: 'waiting_review',
        nextError: {
          code: MODULE_PROPOSAL_WAIT_CODE,
          message: `Importing private collection “${proposal.draft.title}”…`,
        },
        nextResult: { moduleProposal: reservedProposal.summary },
        allowedCurrentStatuses: ['pending', 'importing'],
        idempotentIfAlreadyImporting: true,
      });
    }

    if (decision.action === 'bump_version') {
      const nextSchemaVersion = proposal.schemaVersion + 1;
      if (nextSchemaVersion > 99) {
        throw new BackgroundJobError(
          'Maximum private collection version reached for this proposal.',
          'VERSION_LIMIT',
          400,
        );
      }
      const compiledResult = await compileModuleDraft(proposal.draft, {
        opaqueId: proposal.opaqueId,
        schemaVersion: nextSchemaVersion,
        previousDraft: proposal.draft,
      });
      if (!compiledResult.ok) {
        throw new BackgroundJobError(
          compiledResult.diagnostics.map(d => `${d.path || '(draft)'}: ${d.message}`).join(' '),
          'INVALID_DRAFT',
          400,
        );
      }
      const nextRevision = proposal.revision + 1;
      const nextSummary = buildModuleProposalSummary(compiledResult.compiled, {
        proposalId: proposal.proposalId,
        jobId,
        revision: nextRevision,
        whyExistingFallShort: proposal.summary.whyExistingFallShort,
        alternatives: proposal.summary.alternatives,
        overlappingModules: proposal.summary.overlappingModules,
        origins: proposal.summary.origins,
        expectedSizeNote: proposal.summary.expectedSizeNote,
        stagedRowCount: proposal.summary.stagedRowCount,
        status: 'pending',
        createdAt: proposal.createdAt,
        updatedAt: nowIso,
      });
      const bumpedProposal: ModuleProposalCheckpoint = {
        ...proposal,
        schemaVersion: nextSchemaVersion,
        revision: nextRevision,
        draft: compiledResult.compiled.draft,
        bundle: compiledResult.compiled.bundle,
        proposalHash: compiledResult.compiled.proposalHash,
        contractHash: compiledResult.compiled.contractHash,
        summary: nextSummary,
        status: 'pending',
        reservedAt: undefined,
        updatedAt: nowIso,
      };
      return host.coordinator.jobs.decideModuleProposal(owner, jobId, expected, {
        nextProposal: bumpedProposal,
        nextStatus: 'waiting_review',
        nextStage: 'waiting_review',
        nextError: {
          code: MODULE_PROPOSAL_WAIT_CODE,
          message: `Allocated version ${nextSchemaVersion} for “${proposal.draft.title}”. Review and create privately.`,
        },
        nextResult: { moduleProposal: nextSummary },
        allowedCurrentStatuses: ['pending', 'importing'],
      });
    }

    if (decision.action === 'cancel') {
      const cancelledProposal: ModuleProposalCheckpoint = {
        ...proposal,
        stagedRows: undefined,
        status: 'cancelled',
        summary: { ...proposal.summary, status: 'cancelled', updatedAt: nowIso },
        updatedAt: nowIso,
      };
      return host.coordinator.jobs.decideModuleProposal(owner, jobId, expected, {
        nextProposal: cancelledProposal,
        nextStatus: 'cancelled',
        nextStage: 'cancelled',
        nextError: { code: 'MODULE_PROPOSAL_CANCELLED', message: 'You cancelled creating this private collection.' },
        nextResult: { moduleProposal: cancelledProposal.summary },
      });
    }

    if (decision.action === 'use_existing') {
      const targetUri = decision.existingModuleUri?.trim() ?? '';
      if (!targetUri.startsWith('https://') || isReservedModule(targetUri) || isPlatformModule(targetUri)) {
        throw new BackgroundJobError('Choose an allowed personal collection URI.', 'INVALID_MODULE', 400);
      }
      const directory = await host.capture.directory(owner).catch(() => []);
      const found = directory.find(item => item.bundle.definition.module === targetUri) ?? findModule(targetUri);
      if (!found) {
        throw new BackgroundJobError(
          'The chosen existing collection was not found in your directory.',
          'MODULE_NOT_FOUND',
          404,
        );
      }
      const existingProposal: ModuleProposalCheckpoint = {
        ...proposal,
        stagedRows: undefined,
        status: 'use_existing',
        selectedExistingModule: targetUri,
        summary: {
          ...proposal.summary,
          status: 'use_existing',
          selectedExistingModule: targetUri,
          updatedAt: nowIso,
        },
        updatedAt: nowIso,
      };
      const updated = host.coordinator.jobs.decideModuleProposal(owner, jobId, expected, {
        nextProposal: existingProposal,
        nextStatus: 'queued',
        nextStage: 'queued',
        nextError: null,
        nextResult: null,
      });
      host.coordinator.jobRunner.tick();
      return updated;
    }

    if (decision.action === 'edit') {
      if (!decision.draft) {
        throw new BackgroundJobError('Provide an updated collection draft to apply edits.', 'INVALID_DRAFT', 400);
      }
      const compiledResult = await compileModuleDraft(decision.draft, {
        opaqueId: proposal.opaqueId,
        schemaVersion: proposal.schemaVersion,
        previousDraft: proposal.draft,
      });
      if (!compiledResult.ok) {
        throw new BackgroundJobError(
          compiledResult.diagnostics.map(d => `${d.path || '(draft)'}: ${d.message}`).join(' '),
          'INVALID_DRAFT',
          400,
        );
      }
      const verified = await verifyCompiledModule(compiledResult.compiled, validateImportedSchema);
      if (!verified.valid) {
        throw new BackgroundJobError(
          verified.diagnostics.map(d => `${d.path}: ${d.message}`).join(' '),
          'INVALID_DRAFT',
          400,
        );
      }
      if (host.safety) {
        const verdict = await withUsageScope(
          {
            accountId: owner,
            operationId: `module-proposal-edit:${jobId}:rev-${proposal.revision}`,
            purpose: 'safety',
          },
          () =>
            host.safety!.check({
              stage: 'tool',
              intent:
                'Verify user-edited private collection title, purpose, and field descriptions contain no disallowed content.',
              content: buildProposalSafetyContent(compiledResult.compiled),
            }),
        );
        if (!verdict.allowed) {
          throw new BackgroundJobError(
            'This collection edit could not pass the hosted safety checks.',
            'PROPOSAL_POLICY_BLOCKED',
            422,
          );
        }
      }
      let nextStagedRows = proposal.stagedRows;
      let nextStagedRowCount = 0;
      let nextStagedRowsWarning: string | undefined;
      if (proposal.stagedRows && Object.keys(proposal.stagedRows).length) {
        const checked = await validateStagedRowsAgainstCompiled(compiledResult.compiled, proposal.stagedRows, {
          requireSchema: true,
        });
        nextStagedRowCount = checked.stagedRowCount;
        nextStagedRows = nextStagedRowCount > 0 ? checked.validated : undefined;
        if (checked.invalidCountByType.length || checked.unknownTypes.length) {
          const parts = [
            ...(checked.invalidCountByType.length
              ? [`${checked.invalidCountByType.join(', ')} row(s) no longer match the edited schema and were excluded`]
              : []),
            ...(checked.unknownTypes.length ? [`removed type(s): ${checked.unknownTypes.join(', ')}`] : []),
          ];
          nextStagedRowsWarning = `After your edit, ${parts.join('; ')}.`;
        }
      }
      const nextRevision = proposal.revision + 1;
      const nextSummary = buildModuleProposalSummary(compiledResult.compiled, {
        proposalId: proposal.proposalId,
        jobId,
        revision: nextRevision,
        whyExistingFallShort: proposal.summary.whyExistingFallShort,
        alternatives: proposal.summary.alternatives,
        overlappingModules: proposal.summary.overlappingModules,
        origins: proposal.summary.origins,
        expectedSizeNote: proposal.summary.expectedSizeNote,
        stagedRowCount: nextStagedRowCount || undefined,
        stagedRowsWarning: nextStagedRowsWarning,
        status: 'pending',
        createdAt: proposal.createdAt,
        updatedAt: nowIso,
      });
      const nextProposal: ModuleProposalCheckpoint = {
        ...proposal,
        revision: nextRevision,
        draft: compiledResult.compiled.draft,
        bundle: compiledResult.compiled.bundle,
        proposalHash: compiledResult.compiled.proposalHash,
        contractHash: compiledResult.compiled.contractHash,
        summary: nextSummary,
        stagedRows: nextStagedRows,
        stagedRowsWarning: nextStagedRowsWarning,
        updatedAt: nowIso,
      };
      return host.coordinator.jobs.decideModuleProposal(owner, jobId, expected, {
        nextProposal,
        nextStatus: 'waiting_review',
        nextStage: 'waiting_review',
        nextError: {
          code: MODULE_PROPOSAL_WAIT_CODE,
          message: 'Review the edited private collection before creating it.',
        },
        nextResult: { moduleProposal: nextSummary },
      });
    }

    if (decision.action === 'approve_imported') {
      if (decision.importedBundleHash !== expected.contractHash) {
        throw new BackgroundJobError(
          'The imported collection contract does not match the approved proposal hash.',
          'CONTRACT_MISMATCH',
          409,
        );
      }
      const moduleUri = proposal.bundle.definition.module;
      try {
        const workerDir = await host.capture.directory(owner);
        const importedEntry = workerDir.find(item => item.bundle.definition.module === moduleUri);
        if (importedEntry) {
          const actualHash = hashText(moduleFingerprintSource(importedEntry.bundle));
          if (actualHash !== expected.contractHash) {
            throw new BackgroundJobError(
              'A different definition is already stored at this URI. Use a new versioned URI.',
              'CONTRACT_MISMATCH',
              409,
            );
          }
        }
      } catch (error) {
        if (error instanceof BackgroundJobError) throw error;
      }

      let alreadyAuthorized = false;
      if (decision.requestAccess !== false) {
        try {
          const accessCheck = await host.data(owner, {
            operation: 'check-access',
            module: moduleUri,
            access: 'write',
          });
          alreadyAuthorized = Boolean(accessCheck.ready);
        } catch {
          alreadyAuthorized = false;
        }
      } else {
        alreadyAuthorized = true;
      }

      const importedProposal: ModuleProposalCheckpoint = {
        ...proposal,
        status: 'imported',
        summary: { ...proposal.summary, status: 'imported', updatedAt: nowIso },
        updatedAt: nowIso,
      };
      const updated = host.coordinator.jobs.decideModuleProposal(owner, jobId, expected, {
        nextProposal: importedProposal,
        nextStatus: alreadyAuthorized ? 'queued' : 'waiting_permission',
        nextStage: alreadyAuthorized ? 'queued' : 'waiting_permission',
        nextError: alreadyAuthorized
          ? null
          : {
              code: 'CAPTURE_MODULE_ACCESS_REQUIRED',
              message: `Allow ${proposal.draft.title} access in your Enbox wallet before saving records.`,
            },
        nextResult: alreadyAuthorized
          ? null
          : {
              permissionRequest: { modules: [moduleUri], access: 'write' },
              moduleProposal: importedProposal.summary,
            },
        allowedCurrentStatuses: ['pending', 'importing'],
        idempotentIfAlreadyImported: true,
      });
      host.notifyDirectoryChanged(owner);
      if (alreadyAuthorized) host.coordinator.jobRunner.tick();
      return updated;
    }

    throw new BackgroundJobError('Unsupported collection proposal action.', 'INVALID_ACTION', 400);
  });
}
