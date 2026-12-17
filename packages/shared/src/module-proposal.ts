import type { BackgroundJob } from './background-jobs.js';
import type {
  CompiledModuleProposal,
  DraftFieldKind,
  ModuleDraft,
  ModuleDraftDiff,
} from './module-compiler.js';
import type { ModuleAlternativeGap, ModuleOverlapMatch } from './module-decision.js';
import { isRecord, type ProtocolBundle } from './record-schema.js';

export const MODULE_PROPOSAL_WAIT_CODE = 'MODULE_PROPOSAL_REVIEW_REQUIRED';

export interface ModuleProposalIngestionOutcome {
  type: string;
  identityKey: string;
  status: 'saved' | 'unchanged' | 'dismissed' | 'blocked' | 'rejected' | 'failed';
  recordId?: string;
  operationId?: string;
  reason?: string;
}

export interface ModuleProposalIngestionState {
  snapshotId: string;
  rollbackOrder: string[];
  completedKeysByType: Record<string, string[]>;
  failedKeysByType: Record<string, string[]>;
  outcomes: ModuleProposalIngestionOutcome[];
  counts: {
    saved: number;
    unchanged: number;
    dismissed: number;
    blocked: number;
    rejected: number;
    failed: number;
  };
}
export type ModuleProposalStatus =
  | 'pending'
  | 'importing'
  | 'imported'
  | 'use_existing'
  | 'cancelled';

export interface ModuleProposalColumnSummary {
  name: string;
  kind: DraftFieldKind;
  unit?: string;
  required: boolean;
  description: string;
  references?: { type: string; field: string };
  targetModule?: string;
}

export interface ModuleProposalTypeSummary {
  name: string;
  oneRecord: string;
  identityKind: 'entity' | 'observation';
  identity: string[];
  updateRule: string;
  missingValueRule: string;
  columns: ModuleProposalColumnSummary[];
  /** Bounded synthetic example rows only (never private owner rows). */
  sampleRows: Record<string, unknown>[];
}

export interface ModuleProposalSummary {
  proposalId: string;
  jobId: string;
  revision: number;
  opaqueId: string;
  moduleUri: string;
  title: string;
  purpose: string;
  notFor: string;
  whyExistingFallShort: string;
  alternatives: ModuleAlternativeGap[];
  overlappingModules?: ModuleOverlapMatch[];
  types: ModuleProposalTypeSummary[];
  linkedOwnersNote: string;
  origins?: string[];
  expectedSizeNote?: string;
  proposedAccess: string;
  refreshCostNote: string;
  stagedRowCount?: number;
  stagedRowsWarning?: string;
  proposalHash: string;
  contractHash: string;
  diffFromPrevious?: ModuleDraftDiff;
  upgradeMode?: 'in_place_additive' | 'breaking_new_uri';
  breakingReasons?: string[];
  status: ModuleProposalStatus;
  selectedExistingModule?: string;
  createdAt: string;
  updatedAt: string;
}

/** Private durable checkpoint state (encrypted at rest in BackgroundJobLedger). */
export interface ModuleProposalCheckpoint {
  proposalId: string;
  opaqueId: string;
  schemaVersion: number;
  revision: number;
  draft: ModuleDraft;
  bundle: ProtocolBundle;
  proposalHash: string;
  contractHash: string;
  summary: ModuleProposalSummary;
  /** Optional bounded rows staged for first-batch explicit confirmation after approval. */
  stagedRows?: Record<string, Record<string, unknown>[]>;
  stagedRowsWarning?: string;
  ingestionState?: ModuleProposalIngestionState;
  sourceScope?: string;
  status: ModuleProposalStatus;
  reservedAt?: string;
  selectedExistingModule?: string;
  resumedDone?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type ModuleProposalDecisionAction =
  | 'reserve_import'
  | 'approve_imported'
  | 'bump_version'
  | 'edit'
  | 'use_existing'
  | 'cancel';

export interface ModuleProposalDecisionRequest {
  proposalId: string;
  revision: number;
  proposalHash: string;
  contractHash: string;
  action: ModuleProposalDecisionAction;
  draft?: ModuleDraft;
  existingModuleUri?: string;
  importedBundleHash?: string;
  requestAccess?: boolean;
}

export interface ModuleProposalDetailResponse {
  proposal: ModuleProposalSummary;
  draft: ModuleDraft;
  bundle: ProtocolBundle;
  revision: number;
  proposalHash: string;
  contractHash: string;
}

export function buildModuleProposalSummary(
  compiled: CompiledModuleProposal,
  meta: {
    proposalId: string;
    jobId: string;
    revision: number;
    whyExistingFallShort: string;
    alternatives: ModuleAlternativeGap[];
    overlappingModules?: ModuleOverlapMatch[];
    origins?: string[];
    expectedSizeNote?: string;
    stagedRowCount?: number;
    stagedRowsWarning?: string;
    upgradeMode?: 'in_place_additive' | 'breaking_new_uri';
    breakingReasons?: string[];
    status?: ModuleProposalStatus;
    selectedExistingModule?: string;
    createdAt: string;
    updatedAt: string;
  },
): ModuleProposalSummary {
  const safeOrigins = (meta.origins ?? [])
    .filter(uri => typeof uri === 'string' && /^https:\/\//.test(uri))
    .slice(0, 12);
  const linkedOwnersNote = compiled.links.length
    ? `All ${compiled.draft.types.length} record types stay private in your Enbox wallet; cross-record links (${compiled.links.map(l => `${l.fromType}.${l.fromField} → ${l.toType}.${l.toField}`).join(', ')}) stay inside this collection.`
    : 'All records stay encrypted and private in your Enbox wallet with no external sharing.';

  return {
    proposalId: meta.proposalId,
    jobId: meta.jobId,
    revision: meta.revision,
    opaqueId: compiled.opaqueId,
    moduleUri: compiled.moduleUri,
    title: compiled.draft.title,
    purpose: compiled.draft.purpose,
    notFor: compiled.draft.notFor,
    whyExistingFallShort: meta.whyExistingFallShort.trim().slice(0, 600),
    alternatives: meta.alternatives.slice(0, 5),
    ...(meta.overlappingModules?.length ? { overlappingModules: meta.overlappingModules.slice(0, 5) } : {}),
    types: compiled.draft.types.map(type => ({
      name: type.name,
      oneRecord: type.oneRecord,
      identityKind: type.identityKind,
      identity: [...type.identity],
      updateRule: type.updateRule,
      missingValueRule: type.missingValueRule,
      columns: type.fields.map(field => ({
        name: field.name,
        kind: field.kind,
        ...(field.unit ? { unit: field.unit } : {}),
        required: field.required === true,
        description: field.description,
        ...(field.references ? { references: field.references } : {}),
        ...(field.targetModule ? { targetModule: field.targetModule } : {}),
      })),
      sampleRows: (compiled.previewRows[type.name] ?? []).slice(0, 2),
    })),
    linkedOwnersNote,
    ...(safeOrigins.length ? { origins: safeOrigins } : {}),
    ...(meta.expectedSizeNote ? { expectedSizeNote: meta.expectedSizeNote.trim().slice(0, 240) } : {}),
    proposedAccess:
      'Private definition stored in your Enbox Node only. Wallet read/write access will be asked separately before saving any records; no automatic saving, connector access, or public sharing.',
    refreshCostNote: 'No recurring refresh or external lookup is enabled. Updates happen only when you ask.',
    ...(meta.stagedRowCount ? { stagedRowCount: meta.stagedRowCount } : {}),
    ...(meta.stagedRowsWarning ? { stagedRowsWarning: meta.stagedRowsWarning } : {}),
    proposalHash: compiled.proposalHash,
    contractHash: compiled.contractHash,
    ...(compiled.diffFromPrevious ? { diffFromPrevious: compiled.diffFromPrevious } : {}),
    ...(meta.upgradeMode ? { upgradeMode: meta.upgradeMode } : {}),
    ...(meta.breakingReasons?.length ? { breakingReasons: meta.breakingReasons.slice(0, 8) } : {}),
    status: meta.status ?? 'pending',
    ...(meta.selectedExistingModule ? { selectedExistingModule: meta.selectedExistingModule } : {}),
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

/** Extract a waiting module proposal summary from a BackgroundJob, if present. */
export function jobModuleProposal(job: BackgroundJob): ModuleProposalSummary | undefined {
  if (job.status !== 'waiting_review' || !isRecord(job.result)) return undefined;
  const raw = job.result.moduleProposal;
  if (
    !isRecord(raw) ||
    typeof raw.proposalId !== 'string' ||
    typeof raw.moduleUri !== 'string' ||
    typeof raw.title !== 'string' ||
    typeof raw.revision !== 'number' ||
    typeof raw.proposalHash !== 'string' ||
    typeof raw.contractHash !== 'string' ||
    !Array.isArray(raw.types)
  ) {
    return undefined;
  }
  return raw as unknown as ModuleProposalSummary;
}
