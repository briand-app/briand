import { createHash } from 'node:crypto';
import {
  compileModuleDraft,
  PRIVATE_MODULE_URI_PREFIX,
  verifyCompiledModule,
  type CompiledModuleProposal,
  type ModuleDraftDiagnostic,
} from '@briand/shared/module-compiler';
import {
  decideModuleFit,
  findModuleOverlaps,
  hasExplicitNoSaveNegation,
  type ModuleAlternativeGap,
  type ModuleOverlapDraft,
  type ModuleOverlapMatch,
} from '@briand/shared/module-decision';
import { captureDescriptors, type DirectoryModule } from '@briand/shared/module-directory';
import { prepareModuleIngestionBatch } from '@briand/shared/module-ingestion';
import {
  buildModuleProposalSummary,
  MODULE_PROPOSAL_WAIT_CODE,
  type ModuleProposalCheckpoint,
} from '@briand/shared/module-proposal';
import { isStrictlyAdditiveUpgrade } from '@briand/shared/module-upgrade';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import { JobWaitError } from '../../background-job-runner.js';
import type { InferenceTool } from '../../inference.js';
import { isGuardedInference } from '../../policy.js';
import { validateImportedSchema } from '../../schema-validation.js';
import { defineChatTool, type ChatTurnContext } from '../types.js';

type ToolResult = Awaited<ReturnType<InferenceTool['execute']>>;

const MAX_STAGED_PROPOSAL_ROWS = 250;
const PRIVATE_MODULE_URI_RE = /^https:\/\/briand\.app\/modules\/private\/([a-z0-9][a-z0-9_-]{11,47})(?:\/v(\d+))?$/;
const EXPLICIT_PERSISTENCE_VERB_RE =
  /\b(?:create|build|design|make|propose|track|catalog|catalogue|log|store|save|keep|maintain|collect)\b/i;
const SIMPLE_LINK_KEEP_RE = /\b(?:keep this paper|save this link)\b/i;

const MODULE_PROPOSE_DESCRIPTION =
  'Propose a new private Enbox collection ONLY when the owner explicitly asked to track or catalog structured data that no existing collection can store without losing units, identity, links, or provenance. Describe versioned types, fields, units, identity keys, update rules, missing-value rules, and typed foreign-key references; maintained code compiles schemas, IDs, closed source provenance ({ kind: "import"|"measurement"|"derived", uri: "https://...", observedAt: "<ISO-8601>" }), and wallet rules. Never call this for one-off answers, explicit no-save requests, bookmarks, or views over existing collections.';

const MODULE_PROPOSE_PROPERTIES: Record<string, unknown> = {
  draft: {
    type: 'object',
    description:
      'Versioned ModuleDraft (version: 1). Never declare a "source" field; maintained code compiles closed provenance { kind, uri, observedAt } onto each record.',
    properties: {
      version: { type: 'integer', enum: [1] },
      title: { type: 'string', minLength: 2, maxLength: 80 },
      purpose: { type: 'string', minLength: 10, maxLength: 400 },
      notFor: { type: 'string', minLength: 10, maxLength: 400 },
      agentGuidance: { type: 'string', maxLength: 800 },
      keywords: { type: 'array', maxItems: 16, items: { type: 'string', maxLength: 40 } },
      appViews: {
        type: 'array',
        maxItems: 5,
        items: { type: 'string', enum: ['table', 'board', 'timeline', 'chart', 'cards'] },
      },
      sensitive: { type: 'boolean' },
      provenance: { type: 'string', enum: ['required', 'optional'] },
      types: {
        type: 'array',
        minItems: 1,
        maxItems: 16,
        items: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: 'camelCase record type name (e.g. "release", "artifact", "benchmark").',
            },
            oneRecord: { type: 'string', description: 'What one record of this type represents.' },
            description: { type: 'string' },
            identityKind: { type: 'string', enum: ['entity', 'observation'] },
            identity: {
              type: 'array',
              minItems: 1,
              maxItems: 4,
              items: { type: 'string' },
              description: 'Required scalar field names forming the durable identity key.',
            },
            updateRule: {
              type: 'string',
              description: 'How repeat imports update vs append observations.',
            },
            missingValueRule: {
              type: 'string',
              description: 'Omit unknown optional values instead of inventing zeroes.',
            },
            immutable: { type: 'boolean' },
            maxSizeBytes: { type: 'integer', minimum: 1024, maximum: 65536 },
            fields: {
              type: 'array',
              minItems: 1,
              maxItems: 40,
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: 'camelCase field name (never "source").' },
                  kind: {
                    type: 'string',
                    enum: [
                      'id',
                      'text',
                      'enum',
                      'integer',
                      'number',
                      'boolean',
                      'date',
                      'date-time',
                      'https-url',
                      'sha256',
                      'string-array',
                      'id-array',
                      'money',
                      'quantity',
                      'record-ref',
                    ],
                  },
                  description: { type: 'string' },
                  required: { type: 'boolean' },
                  unit: {
                    type: 'string',
                    description:
                      'Explicit unit for numeric/quantity measurements (e.g. "GiB", "percent", "g", "tokens/s").',
                  },
                  enum: { type: 'array', minItems: 2, maxItems: 64, items: { type: 'string' } },
                  minimum: { type: 'number' },
                  maximum: { type: 'number' },
                  exclusiveMinimum: { type: 'number' },
                  exclusiveMaximum: { type: 'number' },
                  minLength: { type: 'integer', minimum: 1 },
                  maxLength: { type: 'integer', minimum: 1 },
                  minItems: { type: 'integer', minimum: 1 },
                  maxItems: { type: 'integer', minimum: 1 },
                  missingBehavior: { type: 'string' },
                  sensitive: { type: 'boolean' },
                  targetModule: {
                    type: 'string',
                    maxLength: 512,
                    description:
                      'Optional target Enbox module URI for record-ref fields (e.g. https://enbox.id/modules/places/v1).',
                  },
                  references: {
                    type: 'object',
                    description: 'Typed foreign-key reference to a target type identity field.',
                    properties: {
                      type: { type: 'string' },
                      field: { type: 'string' },
                    },
                    required: ['type', 'field'],
                    additionalProperties: false,
                  },
                },
                required: ['name', 'kind', 'description'],
                additionalProperties: false,
              },
            },
            rules: {
              type: 'array',
              maxItems: 4,
              items: {
                type: 'object',
                properties: {
                  kind: { type: 'string', enum: ['unit_bounds', 'require_any_of'] },
                  unitField: { type: 'string' },
                  valueField: { type: 'string' },
                  cases: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        unit: { type: 'string' },
                        minimum: { type: 'number' },
                        maximum: { type: 'number' },
                        exclusiveMinimum: { type: 'number' },
                        exclusiveMaximum: { type: 'number' },
                      },
                      required: ['unit'],
                      additionalProperties: false,
                    },
                  },
                  fields: { type: 'array', items: { type: 'string' } },
                  whenAllMissing: { type: 'array', items: { type: 'string' } },
                },
                required: ['kind'],
                additionalProperties: false,
              },
            },
            examples: {
              type: 'object',
              properties: {
                valid: { type: 'array', items: { type: 'object' } },
                invalid: { type: 'array', items: { type: 'object' } },
              },
            },
          },
          required: [
            'name',
            'oneRecord',
            'description',
            'identityKind',
            'identity',
            'updateRule',
            'missingValueRule',
            'fields',
          ],
          additionalProperties: false,
        },
      },
    },
    required: ['version', 'title', 'purpose', 'notFor', 'types'],
    additionalProperties: false,
  },
  whyExistingFallShort: {
    type: 'string',
    minLength: 10,
    maxLength: 600,
    description: 'Plain explanation of what existing collections would lose.',
  },
  alternatives: {
    type: 'array',
    minItems: 1,
    maxItems: 5,
    items: {
      type: 'object',
      properties: {
        module: { type: 'string', maxLength: 512 },
        label: { type: 'string', maxLength: 120 },
        whyInsufficient: { type: 'string', maxLength: 400 },
        lostInformation: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: { type: 'string', maxLength: 200 },
        },
      },
      required: ['module', 'label', 'whyInsufficient', 'lostInformation'],
      additionalProperties: false,
    },
  },
  evolveModuleUri: {
    type: 'string',
    maxLength: 512,
    description:
      'Optional URI of an existing private collection (https://briand.app/modules/private/<id>/v<N>) to evolve to v<N+1> when the owner asks to extend or revise its schema.',
  },
  origins: {
    type: 'array',
    maxItems: 12,
    items: { type: 'string', maxLength: 512 },
  },
  expectedSizeNote: { type: 'string', maxLength: 240 },
  stagedRows: {
    type: 'object',
    description:
      'Optional bounded map (<=250 rows total) of typeName -> rows[] staged privately for explicit owner confirmation after collection creation. Each row MUST match its schema and include closed source: { kind: "import" | "measurement" | "derived", uri: "https://...", observedAt: "<ISO-8601 date-time>" }.',
    additionalProperties: {
      type: 'array',
      items: { type: 'object' },
    },
  },
};

interface EvolveTarget {
  opaqueId: string;
  targetUri: string;
  nextVersion: number;
  existingBundle: DirectoryModule['bundle'];
}

interface DraftOutline {
  title?: string;
  purpose?: string;
  fields: string[];
  units: string[];
  identity: string[];
  relationships: string[];
  overlapPaths: Array<{
    name: string;
    oneRecord?: string;
    identity: string[];
    fields: string[];
    units: string[];
  }>;
}

/** Records a failed proposal compile/validation attempt against the 1-repair budget and persists checkpoint state. */
function recordProposalRepairFailure(
  ctx: ChatTurnContext,
  diagnostics: readonly ModuleDraftDiagnostic[],
  retryMessage: string,
  exhaustedMessage: string,
): ToolResult {
  const repairs = (ctx.state.moduleProposalRepairs ?? 0) + 1;
  ctx.state.moduleProposalRepairs = repairs;
  ctx.persist('answering');
  return {
    result: {
      status: repairs <= 1 ? 'invalid_draft' : 'draft_failed',
      diagnostics,
      message: repairs <= 1 ? retryMessage : exhaustedMessage,
    },
  };
}

/** True when `moduleUri` is the evolved target URI or another version sharing its opaque private lineage ID. */
function matchesEvolveLineage(moduleUri: string, evolve?: Pick<EvolveTarget, 'targetUri' | 'opaqueId'>): boolean {
  if (!evolve) return false;
  if (moduleUri === evolve.targetUri) return true;
  const baseUri = `${PRIVATE_MODULE_URI_PREFIX}${evolve.opaqueId}`;
  return moduleUri === baseUri || moduleUri.startsWith(`${baseUri}/v`);
}

function extractDraftOutline(rawDraftArg: unknown): DraftOutline {
  const rawDraft = isRecord(rawDraftArg) ? rawDraftArg : {};
  const draftTypes = Array.isArray(rawDraft.types) ? rawDraft.types.filter(isRecord) : [];
  const overlapPaths = draftTypes.map(t => ({
    name: typeof t.name === 'string' ? t.name : '',
    oneRecord: typeof t.oneRecord === 'string' ? t.oneRecord : undefined,
    identity: Array.isArray(t.identity) ? t.identity.filter((x): x is string => typeof x === 'string') : [],
    fields: Array.isArray(t.fields)
      ? t.fields
          .filter(isRecord)
          .map(f => String(f.name ?? ''))
          .filter(Boolean)
      : [],
    units: Array.isArray(t.fields)
      ? t.fields
          .filter(isRecord)
          .map(f => (typeof f.unit === 'string' ? f.unit : ''))
          .filter(Boolean)
      : [],
  }));
  const relationships = draftTypes.flatMap(t =>
    Array.isArray(t.fields)
      ? t.fields
          .filter(f => isRecord(f) && isRecord(f.references))
          .map(
            f =>
              `${String(t.name ?? '')}.${String(f.name ?? '')}->${String((f.references as Record<string, unknown>).type ?? '')}.${String((f.references as Record<string, unknown>).field ?? '')}`,
          )
      : [],
  );
  return {
    title: typeof rawDraft.title === 'string' ? rawDraft.title : undefined,
    purpose: typeof rawDraft.purpose === 'string' ? rawDraft.purpose : undefined,
    fields: overlapPaths.flatMap(p => p.fields),
    units: overlapPaths.flatMap(p => p.units),
    identity: overlapPaths.flatMap(p => p.identity),
    relationships,
    overlapPaths,
  };
}

function resolveEvolveTarget(
  rawEvolveUri: string,
  freshDir: readonly DirectoryModule[],
): { ok: true; evolve?: EvolveTarget } | { ok: false; response: ToolResult } {
  if (!rawEvolveUri) return { ok: true };
  const evolveMatch = PRIVATE_MODULE_URI_RE.exec(rawEvolveUri);
  const existingPrivate = evolveMatch
    ? freshDir.find(entry => entry.bundle.source === 'imported' && entry.bundle.definition.module === rawEvolveUri)
    : undefined;
  if (!evolveMatch || !existingPrivate) {
    return {
      ok: false,
      response: {
        result: {
          status: 'invalid_draft',
          diagnostics: [
            {
              path: '/evolveModuleUri',
              message:
                'evolveModuleUri must name an existing imported private collection URI (https://briand.app/modules/private/<id> or .../v<N>).',
            },
          ],
          message: 'Inspect existing private collections with module_directory before supplying evolveModuleUri.',
        },
      },
    };
  }
  const opaqueId = evolveMatch[1];
  const versionedPrefix = `${PRIVATE_MODULE_URI_PREFIX}${opaqueId}/v`;
  let maxVer = evolveMatch[2] ? Number(evolveMatch[2]) : 1;
  for (const entry of freshDir) {
    const modUri = entry.bundle.definition.module;
    if (!modUri.startsWith(versionedPrefix)) continue;
    const ver = Number(modUri.slice(versionedPrefix.length));
    if (Number.isInteger(ver) && ver > maxVer) maxVer = ver;
  }
  return {
    ok: true,
    evolve: {
      opaqueId,
      targetUri: rawEvolveUri,
      nextVersion: maxVer + 1,
      existingBundle: existingPrivate.bundle,
    },
  };
}

/** Keeps at most one pending proposal per turn: replays exact matches and defers changed or different ones. */
async function handlePendingProposal(
  ctx: ChatTurnContext,
  existingProposal: ModuleProposalCheckpoint,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const compiledIncoming = await compileModuleDraft(args.draft, {
    opaqueId: existingProposal.opaqueId,
    schemaVersion: existingProposal.schemaVersion,
  });
  const sameStaged =
    args.stagedRows === undefined
      ? existingProposal.stagedRows === undefined
      : existingProposal.stagedRows !== undefined &&
        canonicalJson(args.stagedRows) === canonicalJson(existingProposal.stagedRows);
  const sameProposal =
    compiledIncoming.ok &&
    compiledIncoming.compiled.proposalHash === existingProposal.proposalHash &&
    compiledIncoming.compiled.contractHash === existingProposal.contractHash &&
    sameStaged;
  if (!ctx.waits.some(w => w.code === MODULE_PROPOSAL_WAIT_CODE)) {
    ctx.waits.push(
      new JobWaitError(
        'waiting_review',
        MODULE_PROPOSAL_WAIT_CODE,
        `Review the proposed private collection “${existingProposal.summary.title}” before creating it.`,
        { moduleProposal: existingProposal.summary },
      ),
    );
  }
  if (sameProposal) {
    return {
      result: {
        status: 'waiting_review',
        proposalId: existingProposal.proposalId,
        moduleUri: existingProposal.summary.moduleUri,
        message: 'This collection proposal is already waiting for the owner to inspect, edit, or approve.',
      },
    };
  }
  return {
    result: {
      status: 'proposal_already_pending',
      proposalId: existingProposal.proposalId,
      title: existingProposal.summary.title,
      message: `One private collection proposal (“${existingProposal.summary.title}”) is already waiting for the owner in this turn. Finish or cancel it before proposing another collection.`,
    },
  };
}

/**
 * Evaluates existing collection fit and overlap before compiling a proposal:
 * blocks general/no-save turns, routes multi-collection views, and reuses fitting collections
 * (even when missing wallet grants or parent records).
 */
function checkExistingCollectionFit(
  ctx: ChatTurnContext,
  outline: DraftOutline,
  freshDir: readonly DirectoryModule[],
  authorizedModules: readonly string[],
  activeDrafts: readonly ModuleOverlapDraft[],
  evolve?: EvolveTarget,
): { blocked: ToolResult } | { blocked?: undefined; overlaps: ModuleOverlapMatch[] } {
  const decisionContext = {
    directory: freshDir,
    authorizedModules,
    existingDrafts: activeDrafts,
  };
  const queryDecision = decideModuleFit({ query: ctx.input.text }, decisionContext);
  if (queryDecision.outcome === 'answer_only') {
    return {
      blocked: {
        result: {
          status: 'not_requested',
          message: queryDecision.reason,
        },
      },
    };
  }
  if (queryDecision.outcome === 'clarify') {
    const explicitPersistenceVerb =
      EXPLICIT_PERSISTENCE_VERB_RE.test(ctx.input.text) && !SIMPLE_LINK_KEEP_RE.test(ctx.input.text);
    if (!explicitPersistenceVerb) {
      return {
        blocked: {
          result: {
            status: 'clarify_first',
            question: queryDecision.clarifyingQuestion,
            ...(queryDecision.alternatives?.length ? { alternatives: queryDecision.alternatives } : {}),
            message: queryDecision.reason,
          },
        },
      };
    }
  }
  if (queryDecision.outcome === 'view' && queryDecision.selectedModules?.length) {
    return {
      blocked: {
        result: {
          status: 'use_view',
          modules: queryDecision.selectedModules.map(m => ({
            module: m.module,
            label: m.label,
            ...(m.setupRequired ? { setupRequired: m.setupRequired } : {}),
          })),
          message: queryDecision.reason,
        },
      },
    };
  }
  if (queryDecision.outcome === 'reuse' && queryDecision.selectedModules?.length) {
    const primary = queryDecision.selectedModules[0];
    const draftAwareDecision = decideModuleFit(
      {
        query: ctx.input.text,
        unitOfRecord: outline.purpose,
        requiredFields: outline.fields.length ? outline.fields : undefined,
        requiredUnits: outline.units.length ? outline.units : undefined,
        identityHints: outline.identity.length ? outline.identity : undefined,
        relationships: outline.relationships.length ? outline.relationships : undefined,
      },
      decisionContext,
    );
    const builtInExplicitlyMatches =
      primary.source === 'catalog' &&
      (draftAwareDecision.outcome === 'reuse' ||
        ctx.input.text.toLowerCase().includes(primary.label.toLowerCase()) ||
        Boolean(primary.setupRequired?.parentRequired) ||
        /\bhttps?:\/\/\S+/i.test(ctx.input.text));
    const evolvingThisImported = primary.source === 'imported' && matchesEvolveLineage(primary.module, evolve);
    if ((primary.source === 'imported' && !evolvingThisImported) || builtInExplicitlyMatches) {
      return {
        blocked: {
          result: {
            status: 'reuse_existing',
            module: primary.module,
            label: primary.label,
            ...(primary.setupRequired ? { setupRequired: primary.setupRequired } : {}),
            message: primary.setupRequired?.missingGrant
              ? `${primary.label} already fits this request and only needs wallet access. Use module_directory / records_save to request access instead of proposing a new collection.`
              : primary.setupRequired?.parentRequired
                ? `${primary.label} already fits this request after setting up its parent (${primary.setupRequired.parentRequired.label}). Use records_save instead of proposing a new collection.`
                : `Existing collection “${primary.label}” already fits this request. Inspect it with module_directory and reuse it instead of proposing a duplicate.`,
          },
        },
      };
    }
  }

  const overlaps = findModuleOverlaps(
    {
      title: outline.title,
      purpose: outline.purpose,
      query: ctx.input.text,
      paths: outline.overlapPaths,
    },
    freshDir,
    activeDrafts,
    ctx.state.moduleProposal?.proposalId,
  );
  const strongImported = overlaps.find(
    m => m.source === 'imported' && m.strong && m.module && !matchesEvolveLineage(m.module, evolve),
  );
  if (strongImported) {
    return {
      blocked: {
        result: {
          status: 'reuse_existing',
          module: strongImported.module,
          label: strongImported.label,
          reasons: strongImported.similarityReasons,
          message: `An existing private collection (“${strongImported.label}”, ${strongImported.module}) already matches this domain. Inspect it with module_directory to reuse it, or pass evolveModuleUri: "${strongImported.module}" if the owner asked to evolve its schema to the next version.`,
        },
      },
    };
  }
  const strongDraft = overlaps.find(m => m.source === 'draft' && m.strong);
  if (strongDraft) {
    return {
      blocked: {
        result: {
          status: 'existing_draft',
          proposalId: strongDraft.id,
          label: strongDraft.label,
          message: `A pending collection proposal (“${strongDraft.label}”) is already awaiting owner review.`,
        },
      },
    };
  }
  return { overlaps };
}

async function compileAndVerifyProposal(
  ctx: ChatTurnContext,
  rawDraftArg: unknown,
  evolve?: EvolveTarget,
): Promise<
  | {
      ok: true;
      compiled: CompiledModuleProposal;
      upgradeMode?: 'in_place_additive' | 'breaking_new_uri';
      breakingReasons?: string[];
    }
  | { ok: false; response: ToolResult }
> {
  const opaqueId = evolve?.opaqueId ?? ctx.state.moduleProposal?.opaqueId;
  let upgradeMode: 'in_place_additive' | 'breaking_new_uri' | undefined;
  let breakingReasons: string[] | undefined;
  let compiledResult = await compileModuleDraft(rawDraftArg, {
    ...(opaqueId ? { opaqueId } : {}),
    ...(evolve ? { moduleUriOverride: evolve.targetUri } : {}),
  });
  if (compiledResult.ok && evolve) {
    const additiveCheck = isStrictlyAdditiveUpgrade(evolve.existingBundle, compiledResult.compiled.bundle);
    if (additiveCheck.additive) {
      upgradeMode = 'in_place_additive';
    } else {
      upgradeMode = 'breaking_new_uri';
      breakingReasons = additiveCheck.reasons;
      compiledResult = await compileModuleDraft(rawDraftArg, {
        ...(opaqueId ? { opaqueId } : {}),
        ...(evolve.nextVersion ? { schemaVersion: evolve.nextVersion } : {}),
      });
    }
  }
  if (!compiledResult.ok) {
    return {
      ok: false,
      response: recordProposalRepairFailure(
        ctx,
        compiledResult.diagnostics,
        'Fix the listed schema diagnostics and call module_propose once more.',
        'Could not compile a valid collection draft after one repair. Preserve and present your research findings plainly instead.',
      ),
    };
  }
  const verified = await verifyCompiledModule(compiledResult.compiled, validateImportedSchema);
  if (!verified.valid) {
    return {
      ok: false,
      response: recordProposalRepairFailure(
        ctx,
        verified.diagnostics,
        'Fix the listed schema validation errors and call module_propose once more.',
        'Compiled schema verification failed after one repair. Present your research findings plainly instead.',
      ),
    };
  }
  return { ok: true, compiled: compiledResult.compiled, upgradeMode, breakingReasons };
}

async function checkProposalSafety(
  ctx: ChatTurnContext,
  compiled: CompiledModuleProposal,
): Promise<ToolResult | undefined> {
  if (!ctx.options.safety || isGuardedInference(ctx.workspace.inference)) return undefined;
  const verdict = await ctx.options.safety.check({
    stage: 'tool',
    intent: 'Screen a proposed private collection definition for disallowed content or embedded credentials.',
    content: {
      title: compiled.draft.title,
      purpose: compiled.draft.purpose,
      notFor: compiled.draft.notFor,
      types: compiled.draft.types.map(t => ({
        name: t.name,
        oneRecord: t.oneRecord,
        fields: t.fields.map(f => ({ name: f.name, description: f.description })),
      })),
    },
    signal: ctx.context.signal,
  });
  if (!verdict.allowed) {
    return {
      result: {
        status: 'blocked',
        message: 'This collection proposal could not pass hosted safety checks.',
      },
    };
  }
  return undefined;
}

async function validateProposalStagedRows(
  ctx: ChatTurnContext,
  rawStagedArg: unknown,
  compiled: CompiledModuleProposal,
): Promise<
  | { ok: true; stagedRows?: Record<string, Record<string, unknown>[]>; stagedRowCount: number }
  | { ok: false; response: ToolResult }
> {
  if (rawStagedArg === undefined) return { ok: true, stagedRowCount: 0 };
  if (!isRecord(rawStagedArg)) {
    return {
      ok: false,
      response: recordProposalRepairFailure(
        ctx,
        [
          {
            path: '/stagedRows',
            message: 'stagedRows must be an object mapping typeName to an array of row objects.',
          },
        ],
        'Fix stagedRows and call module_propose once more.',
        'Staged rows remained invalid after one repair. Present your research findings plainly instead.',
      ),
    };
  }

  const rawStaged: Record<string, Record<string, unknown>[]> = {};
  const stagedDiagnostics: ModuleDraftDiagnostic[] = [];
  let incomingTotal = 0;
  for (const [typeName, rawList] of Object.entries(rawStagedArg)) {
    if (!Array.isArray(rawList)) {
      stagedDiagnostics.push({
        path: `/stagedRows/${typeName}`,
        message: `stagedRows.${typeName} must be an array.`,
      });
      continue;
    }
    const rows: Record<string, unknown>[] = [];
    for (const [rowIdx, rowVal] of rawList.entries()) {
      if (!isRecord(rowVal)) {
        stagedDiagnostics.push({
          path: `/stagedRows/${typeName}/${rowIdx}`,
          message: 'Each staged row must be a JSON object.',
        });
        continue;
      }
      rows.push(rowVal);
    }
    incomingTotal += rows.length;
    if (rows.length) rawStaged[typeName] = rows;
  }
  if (incomingTotal > MAX_STAGED_PROPOSAL_ROWS) {
    stagedDiagnostics.push({
      path: '/stagedRows',
      message: `At most ${MAX_STAGED_PROPOSAL_ROWS} initial rows can be staged in one proposal (received ${incomingTotal}). Split larger imports into explicit follow-up batches instead of truncating silently.`,
    });
  }

  const batch = prepareModuleIngestionBatch({
    draft: compiled.draft,
    incomingByType: rawStaged,
  });
  for (const unknownType of batch.unknownTypes) {
    stagedDiagnostics.push({
      path: `/stagedRows/${unknownType}`,
      message: `Unknown record type "${unknownType}" in stagedRows. Valid types: ${compiled.draft.types.map(t => t.name).join(', ')}.`,
    });
  }

  const descriptors = new Map(captureDescriptors(compiled.bundle).map(d => [d.path, d]));
  const validated: Record<string, Record<string, unknown>[]> = {};
  let stagedRowCount = 0;
  for (const typeName of batch.layerOrder) {
    const desc = descriptors.get(typeName);
    const rows: Record<string, unknown>[] = [];
    for (const row of batch.rowsByType[typeName] ?? []) {
      if (row.status === 'rejected' || row.status === 'unlinked' || !row.normalized) {
        stagedDiagnostics.push({
          path: `/stagedRows/${typeName}/${row.index}`,
          message: row.issues.map(i => i.message).join(' ') || 'Row failed validation or referential integrity.',
        });
        continue;
      }
      if (desc?.schema) {
        const schemaCheck = await validateImportedSchema(desc.schema, compiled.bundle.schemas, row.normalized);
        if (!schemaCheck.valid) {
          stagedDiagnostics.push({
            path: `/stagedRows/${typeName}/${row.index}`,
            message: schemaCheck.errors
              .map(e => `${e.instancePath || '(record)'} ${e.message ?? e.keyword}`)
              .slice(0, 4)
              .join('; '),
          });
          continue;
        }
      }
      rows.push(row.normalized);
      stagedRowCount += 1;
    }
    if (rows.length) validated[typeName] = rows;
  }

  if (stagedDiagnostics.length) {
    return {
      ok: false,
      response: recordProposalRepairFailure(
        ctx,
        stagedDiagnostics.slice(0, 20),
        'One or more staged rows failed schema or link validation. Fix or remove invalid rows and call module_propose once more.',
        'Staged initial rows failed validation after one repair. Present your research findings plainly instead.',
      ),
    };
  }
  return { ok: true, stagedRows: stagedRowCount > 0 ? validated : undefined, stagedRowCount };
}

function normalizeProposalAlternatives(rawAlternatives: unknown): ModuleAlternativeGap[] {
  if (!Array.isArray(rawAlternatives)) return [];
  return rawAlternatives
    .filter(isRecord)
    .slice(0, 5)
    .map(alt => ({
      module: String(alt.module ?? ''),
      label: String(alt.label ?? ''),
      whyInsufficient: String(alt.whyInsufficient ?? ''),
      lostInformation: Array.isArray(alt.lostInformation)
        ? alt.lostInformation.filter((item): item is string => typeof item === 'string').slice(0, 8)
        : [],
    }));
}

async function executeModulePropose(ctx: ChatTurnContext, args: Record<string, unknown>): Promise<ToolResult> {
  if (ctx.state.moduleProposal?.status === 'imported' || ctx.state.moduleProposal?.status === 'use_existing') {
    return {
      result: {
        status: 'already_settled',
        module: ctx.state.moduleProposal.selectedExistingModule ?? ctx.state.moduleProposal.bundle.definition.module,
        message: 'The collection decision was already settled in this turn.',
      },
    };
  }
  if (
    ctx.state.moduleProposal &&
    (ctx.state.moduleProposal.status === 'pending' || ctx.state.moduleProposal.status === 'importing')
  ) {
    return handlePendingProposal(ctx, ctx.state.moduleProposal, args);
  }
  // Hard-enforce the 1-repair cap: after 2 failed attempts (initial + 1 repair), refuse further compiles in this turn.
  if ((ctx.state.moduleProposalRepairs ?? 0) >= 2) {
    return {
      result: {
        status: 'draft_failed',
        message:
          'Collection draft already failed after one repair in this turn. Present your research findings plainly instead.',
      },
    };
  }
  if (hasExplicitNoSaveNegation(ctx.input.text)) {
    return {
      result: {
        status: 'not_requested',
        message:
          'The owner explicitly asked not to save or store records; answer directly without proposing a collection.',
      },
    };
  }

  return ctx.workspace.withModuleAuthoringLock(ctx.owner, async () => {
    const [freshDir, access] = await Promise.all([ctx.refreshDirectory(), ctx.getAccessStatus()]);
    const activeDrafts = ctx.workspace.coordinator.jobs.listActiveModuleProposalDrafts(ctx.owner);
    const outline = extractDraftOutline(args.draft);

    const rawEvolveUri = typeof args.evolveModuleUri === 'string' ? args.evolveModuleUri.trim() : '';
    const evolveResult = resolveEvolveTarget(rawEvolveUri, freshDir);
    if (!evolveResult.ok) return evolveResult.response;

    const fit = checkExistingCollectionFit(
      ctx,
      outline,
      freshDir,
      access.modules ?? [],
      activeDrafts,
      evolveResult.evolve,
    );
    if (fit.blocked) return fit.blocked;

    const compiled = await compileAndVerifyProposal(ctx, args.draft, evolveResult.evolve);
    if (!compiled.ok) return compiled.response;

    const safetyBlocked = await checkProposalSafety(ctx, compiled.compiled);
    if (safetyBlocked) return safetyBlocked;

    const staged = await validateProposalStagedRows(ctx, args.stagedRows, compiled.compiled);
    if (!staged.ok) return staged.response;

    const nowIso = new Date().toISOString();
    const proposalId =
      ctx.state.moduleProposal?.proposalId ??
      `prop-${createHash('sha256').update(`${ctx.context.lease.job.id}:${compiled.compiled.opaqueId}`).digest('hex').slice(0, 20)}`;
    const summary = buildModuleProposalSummary(compiled.compiled, {
      proposalId,
      jobId: ctx.context.lease.job.id,
      revision: 1,
      whyExistingFallShort: String(args.whyExistingFallShort ?? ''),
      alternatives: normalizeProposalAlternatives(args.alternatives),
      overlappingModules: fit.overlaps.filter(m => m.source !== 'catalog'),
      origins: Array.isArray(args.origins) ? args.origins.filter((o): o is string => typeof o === 'string') : undefined,
      expectedSizeNote: typeof args.expectedSizeNote === 'string' ? args.expectedSizeNote : undefined,
      stagedRowCount: staged.stagedRowCount || undefined,
      ...(compiled.upgradeMode ? { upgradeMode: compiled.upgradeMode } : {}),
      ...(compiled.breakingReasons?.length ? { breakingReasons: compiled.breakingReasons } : {}),
      status: 'pending',
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    ctx.state.moduleProposal = {
      proposalId,
      opaqueId: compiled.compiled.opaqueId,
      schemaVersion: compiled.compiled.schemaVersion,
      revision: 1,
      draft: compiled.compiled.draft,
      bundle: compiled.compiled.bundle,
      proposalHash: compiled.compiled.proposalHash,
      contractHash: compiled.compiled.contractHash,
      summary,
      ...(staged.stagedRows ? { stagedRows: staged.stagedRows } : {}),
      status: 'pending',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    ctx.persist('module_proposal_prepared');
    ctx.waits.push(
      new JobWaitError(
        'waiting_review',
        MODULE_PROPOSAL_WAIT_CODE,
        `Review the proposed private collection “${summary.title}” before creating it.`,
        { moduleProposal: summary },
      ),
    );
    return {
      result: {
        status: 'waiting_review',
        proposalId,
        moduleUri: summary.moduleUri,
        message:
          'The proposal is waiting for the owner to inspect, edit, or approve it privately. Briefly summarize what you proposed and why existing collections fell short.',
      },
    };
  });
}

/** Builds module-authoring chat tools (`module_propose`) when authoring is enabled or explicitly opted in. */
export function buildModuleAuthoringTools(ctx: ChatTurnContext): InferenceTool[] {
  const authoringEnabled =
    ctx.workspace.moduleAuthoringMode === 'enabled' ||
    (ctx.workspace.moduleAuthoringMode === 'opt-in' && ctx.input.allowModuleAuthoring === true);
  if (!authoringEnabled) return [];
  return [
    defineChatTool(
      'module_propose',
      MODULE_PROPOSE_DESCRIPTION,
      MODULE_PROPOSE_PROPERTIES,
      ['draft', 'whyExistingFallShort', 'alternatives'],
      args => executeModulePropose(ctx, args),
    ),
  ];
}
