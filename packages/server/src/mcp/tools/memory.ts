import { createHash } from 'node:crypto';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import {
  computeMemoryRevisionFingerprint,
  MEMORY_CATEGORIES,
  MEMORY_KINDS,
  type MemoryCategory,
  type MemoryEvidence,
  type MemoryKind,
  type MemoryRecord,
  normalizeSlotKey,
} from '@briand/shared/memory';
import type { McpConnectedProfile } from '@briand/shared/profile-identity';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import { hybridRecallMemories } from '../../memory.js';
import { memoryCitationUrl } from '../presentation.js';
import { presentJobOutcome } from '../server/jobs.js';
import {
  buildModuleCapabilitiesSummary,
  loadFilteredMemoriesWithCoverage,
  readConnectedProfile,
} from '../server/profile.js';
import {
  DEFAULT_CATEGORY_BY_KIND,
  type McpServerContext,
  type McpToolHandler,
  MemoryMcpError,
  type ModuleCapabilitiesSummary,
  toMcpMemoryView,
} from '../server/types.js';
import { verifyMemoryVersionHandle } from '../version-handles.js';

type PreparedMemoryProposal =
  | { deduplicated: true; existingJob: BackgroundJob; payloadDigest: string }
  | {
      deduplicated: false;
      idempotencyKey: string;
      payloadDigest: string;
      memoryInput: Omit<MemoryRecord, 'id'>;
    };

function computeMemoryProposalDigest(input: {
  content: string;
  category: MemoryCategory;
  kind: MemoryKind;
  slotKey?: string;
  supersedesId?: string;
  expectedVersion?: string;
  evidence: MemoryEvidence[];
  conversationExternalId?: string;
}): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        content: input.content,
        category: input.category,
        kind: input.kind,
        ...(input.slotKey ? { slotKey: input.slotKey } : {}),
        ...(input.supersedesId ? { supersedesId: input.supersedesId } : {}),
        ...(input.expectedVersion ? { expectedVersion: input.expectedVersion } : {}),
        evidence: input.evidence,
        ...(input.conversationExternalId ? { conversationExternalId: input.conversationExternalId } : {}),
      }),
    )
    .digest('hex');
}

async function verifyPredecessorRevision(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  input: { supersedesId: string; kind: MemoryKind; slotKey?: string; expectedVersion?: string },
): Promise<string> {
  const memState = await loadFilteredMemoriesWithCoverage(ctx, entry);
  if (!memState.complete || !memState.dataAuthorized) {
    throw new MemoryMcpError(
      'Cannot verify the memory revision because memory or suppression coverage is incomplete.',
      409,
      'MEMORY_REVISION_UNVERIFIABLE',
    );
  }
  const predecessor = memState.visible.find(m => m.id === input.supersedesId);
  if (!predecessor || predecessor.status !== 'confirmed') {
    throw new MemoryMcpError(
      'The target memory is no longer an active confirmed revision. Call memory_recall to inspect the current memory before proposing a correction.',
      409,
      'STALE_MEMORY_VERSION',
    );
  }
  if (predecessor.kind && predecessor.kind !== input.kind) {
    throw new MemoryMcpError(
      `Correction kind "${input.kind}" must match the target memory kind "${predecessor.kind}".`,
      400,
      'MEMORY_KIND_MISMATCH',
    );
  }
  const predSlot = normalizeSlotKey(predecessor.slotKey);
  if (input.slotKey && predSlot && input.slotKey !== predSlot) {
    throw new MemoryMcpError(
      `Correction slotKey "${input.slotKey}" does not match target slot "${predSlot}".`,
      400,
      'MEMORY_SLOT_MISMATCH',
    );
  }
  const computed = await computeMemoryRevisionFingerprint(predecessor.id, memState.allNonPurged);
  if (!computed || !computed.bounded) {
    throw new MemoryMcpError(
      'Memory lineage exceeded verification depth; review in Briand directly.',
      409,
      'MEMORY_REVISION_UNVERIFIABLE',
    );
  }
  if (input.expectedVersion) {
    const verified = verifyMemoryVersionHandle(ctx.versionSecret, input.expectedVersion, {
      ownerDid: entry.ownerDid,
      actorId: entry.spiffeId,
      grantGeneration: ctx.lineage(entry),
      memoryId: predecessor.id,
      slotKey: predSlot ?? '',
      kind: predecessor.kind ?? 'fact',
    });
    if (!verified.ok || verified.revisionFingerprint !== computed.fingerprint) {
      throw new MemoryMcpError(
        'This memory changed since you last recalled it (for example after a merge, restore, or edit). Call memory_recall before proposing a correction.',
        409,
        'STALE_MEMORY_VERSION',
      );
    }
  }
  return computed.fingerprint;
}

function normalizeMemoryProposalFields(raw: Record<string, unknown>, fallbackConvExt?: string) {
  const content = String(raw.content || '').trim();
  const kind: MemoryKind = (MEMORY_KINDS as readonly string[]).includes(String(raw.kind))
    ? (raw.kind as MemoryKind)
    : 'fact';
  const category: MemoryCategory = (MEMORY_CATEGORIES as readonly string[]).includes(String(raw.category))
    ? (raw.category as MemoryCategory)
    : DEFAULT_CATEGORY_BY_KIND[kind];
  const evidence: MemoryEvidence[] = Array.isArray(raw.evidence)
    ? (raw.evidence as MemoryEvidence[]).map(item => ({ ...item }))
    : [];
  const conversationExternalId =
    typeof raw.conversationExternalId === 'string' && raw.conversationExternalId.trim()
      ? raw.conversationExternalId.trim()
      : fallbackConvExt;
  if (conversationExternalId && !evidence.some(ev => ev.conversationId === conversationExternalId)) {
    evidence.unshift({ conversationId: conversationExternalId });
  }
  const slotKey = normalizeSlotKey(raw.slotKey);
  const supersedesId =
    typeof raw.supersedesId === 'string' && raw.supersedesId.trim() ? raw.supersedesId.trim() : undefined;
  const expectedVersion =
    typeof raw.expectedVersion === 'string' && raw.expectedVersion.trim() ? raw.expectedVersion.trim() : undefined;
  return {
    content,
    category,
    kind,
    ...(slotKey ? { slotKey } : {}),
    ...(supersedesId ? { supersedesId } : {}),
    ...(expectedVersion ? { expectedVersion } : {}),
    evidence,
    ...(conversationExternalId ? { conversationExternalId } : {}),
  };
}

function parseMemoryProposalInput(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  args: Record<string, unknown>,
) {
  const fields = normalizeMemoryProposalFields(args);
  const idempotencyKey = String(args.idempotencyKey || '').trim();
  if (!ctx.isMemoryScopeAllowed(entry, fields.kind)) {
    throw new MemoryMcpError(
      `Connector "${entry.clientId}" is not authorized for memory scope "${fields.kind}".`,
      403,
      'FORBIDDEN_SCOPE',
    );
  }
  if (fields.conversationExternalId && fields.conversationExternalId.length > 160) {
    throw new MemoryMcpError('conversationExternalId must be at most 160 characters.', 400);
  }
  if (
    fields.conversationExternalId &&
    ctx.options.background?.coordinator.jobs.isForgottenSource(entry.ownerDid, fields.conversationExternalId)
  ) {
    throw new MemoryMcpError(
      'This conversation was forgotten. Start a new conversation before saving new information.',
      410,
      'SOURCE_FORGOTTEN',
    );
  }
  if (fields.expectedVersion && !fields.supersedesId) {
    throw new MemoryMcpError('Provide supersedesId when passing expectedVersion.', 400);
  }
  const payloadDigest = computeMemoryProposalDigest(fields);
  return { ...fields, idempotencyKey, payloadDigest };
}

const LEGACY_MEMORY_PROPOSAL_KEYS = new Set([
  'content',
  'category',
  'kind',
  'slotKey',
  'supersedesId',
  'reviewedPredecessorVersion',
  'status',
  'originClass',
  'evidence',
  'provenance',
]);

async function matchesLegacyMemoryProposalInput(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  existingJob: BackgroundJob,
  existingInput: Record<string, unknown>,
  parsed: ReturnType<typeof parseMemoryProposalInput>,
): Promise<boolean> {
  // Pre-PR-#38 jobs stored `{ memory: { ...memory, provenance } }` without `mcpPayloadDigest`.
  if (Object.keys(existingInput).some(key => key !== 'memory')) return false;
  const existingLineage = ctx.originLineage(existingJob.origin);
  if (existingLineage === undefined || existingLineage !== ctx.lineage(entry)) return false;
  const existingMemory = existingInput.memory;
  if (!isRecord(existingMemory)) return false;
  if (Object.keys(existingMemory).some(key => !LEGACY_MEMORY_PROPOSAL_KEYS.has(key))) return false;
  if (existingMemory.status !== undefined && existingMemory.status !== 'unreviewed') return false;
  if (existingMemory.originClass !== undefined && existingMemory.originClass !== 'agent') return false;
  if (existingMemory.provenance !== undefined) {
    if (!isRecord(existingMemory.provenance)) return false;
    if (existingMemory.provenance.spiffeId !== undefined && existingMemory.provenance.spiffeId !== entry.spiffeId) {
      return false;
    }
    if (
      existingMemory.provenance.registrationEntryId !== undefined &&
      existingMemory.provenance.registrationEntryId !== entry.entryId
    ) {
      return false;
    }
  }
  if (
    existingMemory.content !== parsed.content ||
    existingMemory.category !== parsed.category ||
    existingMemory.kind !== parsed.kind
  ) {
    return false;
  }
  const existingSlotKey =
    existingMemory.slotKey === undefined
      ? undefined
      : typeof existingMemory.slotKey === 'string'
        ? normalizeSlotKey(existingMemory.slotKey)
        : null;
  if (existingSlotKey === null || existingSlotKey !== parsed.slotKey) return false;
  const existingSupersedesId =
    existingMemory.supersedesId === undefined
      ? undefined
      : typeof existingMemory.supersedesId === 'string'
        ? existingMemory.supersedesId
        : null;
  if (existingSupersedesId === null || existingSupersedesId !== parsed.supersedesId) return false;
  if (!parsed.supersedesId && existingMemory.reviewedPredecessorVersion !== undefined) return false;
  if (!Array.isArray(existingMemory.evidence)) return false;
  if (canonicalJson(existingMemory.evidence) !== canonicalJson(parsed.evidence)) return false;
  if (parsed.expectedVersion) {
    if (typeof existingMemory.reviewedPredecessorVersion !== 'string' || !parsed.supersedesId) return false;
    const direct = verifyMemoryVersionHandle(ctx.versionSecret, parsed.expectedVersion, {
      ownerDid: entry.ownerDid,
      actorId: entry.spiffeId,
      grantGeneration: ctx.lineage(entry),
      memoryId: parsed.supersedesId,
      slotKey: parsed.slotKey ?? '',
      kind: parsed.kind,
    });
    if (direct.ok) {
      if (direct.revisionFingerprint !== existingMemory.reviewedPredecessorVersion) return false;
    } else if (!parsed.slotKey) {
      const memState = await loadFilteredMemoriesWithCoverage(ctx, entry).catch(() => undefined);
      const predecessor = memState?.visible.find(item => item.id === parsed.supersedesId);
      const predSlot = normalizeSlotKey(predecessor?.slotKey);
      if (!predSlot) return false;
      const withPredSlot = verifyMemoryVersionHandle(ctx.versionSecret, parsed.expectedVersion, {
        ownerDid: entry.ownerDid,
        actorId: entry.spiffeId,
        grantGeneration: ctx.lineage(entry),
        memoryId: parsed.supersedesId,
        slotKey: predSlot,
        kind: parsed.kind,
      });
      if (!withPredSlot.ok || withPredSlot.revisionFingerprint !== existingMemory.reviewedPredecessorVersion) {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

async function prepareMemoryProposal(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  args: Record<string, unknown>,
): Promise<PreparedMemoryProposal> {
  const parsed = parseMemoryProposalInput(ctx, entry, args);
  const { content, idempotencyKey, kind, category, evidence, slotKey, supersedesId, expectedVersion, payloadDigest } =
    parsed;

  const jobs = ctx.options.background!.coordinator.jobs;
  const bgKey = ctx.backgroundKey(entry, idempotencyKey);
  const existingJob =
    jobs.findByIdempotencyKey(entry.ownerDid, `memory.propose:${bgKey}`) ??
    jobs.findByIdempotencyKey(entry.ownerDid, bgKey);
  if (existingJob) {
    const existingInput = jobs.input(entry.ownerDid, existingJob.id);
    const sameOwnerAndActor =
      existingJob.kind === 'memory.propose' &&
      existingJob.origin?.channel === 'mcp' &&
      existingJob.origin.actorId === entry.spiffeId;
    const sameLineage =
      ctx.originLineage(existingJob.origin) === undefined ||
      ctx.originLineage(existingJob.origin) === ctx.lineage(entry);
    let matches = false;
    if (sameOwnerAndActor && isRecord(existingInput)) {
      if (typeof existingInput.mcpPayloadDigest === 'string') {
        matches = sameLineage && existingInput.mcpPayloadDigest === payloadDigest;
      } else if (existingInput.mcpPayloadDigest === undefined) {
        matches = await matchesLegacyMemoryProposalInput(ctx, entry, existingJob, existingInput, parsed);
      }
    }
    if (!matches) {
      throw new MemoryMcpError(
        'This idempotencyKey was already used for a different memory proposal.',
        409,
        'IDEMPOTENCY_CONFLICT',
      );
    }
    return { deduplicated: true, existingJob, payloadDigest };
  }

  // Plan 16: Validate predecessor revision, kind, slot, and suppression coverage BEFORE staging any item.
  const reviewedPredecessorVersion = supersedesId
    ? await verifyPredecessorRevision(ctx, entry, { supersedesId, kind, slotKey, expectedVersion })
    : undefined;

  const excerpts = evidence
    .map(ev => (typeof ev?.excerpt === 'string' ? ev.excerpt : undefined))
    .filter((ex): ex is string => ex !== undefined);
  for (const excerpt of excerpts) ctx.checkProposalTextSync(excerpt);
  ctx.checkProposalTextSync(content);

  const [, contentSafety] = await Promise.all([
    Promise.all(excerpts.map(excerpt => ctx.screenProposalSafety(excerpt))),
    ctx.screenProposalSafety(content),
  ]);
  const { offlineQuarantined } = contentSafety;
  const nowIso = new Date(ctx.now()).toISOString();
  const provenance = ctx.buildConnectorProvenance(entry, offlineQuarantined);

  const memoryInput: Omit<MemoryRecord, 'id'> = {
    content,
    category,
    kind,
    ...(slotKey ? { slotKey } : {}),
    ...(supersedesId ? { supersedesId } : {}),
    ...(reviewedPredecessorVersion ? { reviewedPredecessorVersion } : {}),
    status: 'unreviewed',
    originClass: 'agent',
    evidence,
    validFrom: nowIso,
    provenance,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  return { deduplicated: false, idempotencyKey, payloadDigest, memoryInput };
}

function commitPreparedMemoryProposal(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  prepared: PreparedMemoryProposal,
  effectiveScopes?: readonly string[],
): Record<string, unknown> {
  if (prepared.deduplicated) {
    return { ...presentJobOutcome(ctx, prepared.existingJob), deduplicated: true };
  }
  const {
    createdAt: _created,
    updatedAt: _updated,
    validFrom: _valid,
    provenance: originalProvenance,
    ...memory
  } = prepared.memoryInput;
  const { recordedAt: _recorded, grantGeneration: _generation, ...actor } = originalProvenance!;
  const job = ctx.options.background!.submit(
    entry.ownerDid,
    'memory.propose',
    { memory: { ...memory, provenance: actor }, mcpPayloadDigest: prepared.payloadDigest },
    ctx.backgroundKey(entry, prepared.idempotencyKey),
    ctx.origin(entry, effectiveScopes),
  );
  return presentJobOutcome(ctx, job);
}

async function proposeMemory(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  args: Record<string, unknown>,
  effectiveScopes?: readonly string[],
): Promise<Record<string, unknown>> {
  const prepared = await prepareMemoryProposal(ctx, entry, args);
  return commitPreparedMemoryProposal(ctx, entry, prepared, effectiveScopes);
}

async function recallMemoryHistory(
  ctx: McpServerContext,
  params: {
    query: string;
    limit: number;
    scoped: MemoryRecord[];
    coverage: 'complete' | 'partial';
    profile?: McpConnectedProfile;
    moduleCapabilities?: ModuleCapabilitiesSummary;
    versionFor: (m: MemoryRecord) => Promise<string | undefined>;
  },
): Promise<Record<string, unknown>> {
  const qLower = params.query.toLowerCase();
  const qTokens = qLower.split(/[^a-z0-9]+/).filter(token => token.length >= 2);
  const historyMatches =
    qLower === '*' || qLower === 'all'
      ? params.scoped
      : params.scoped
          .map(m => {
            const hay = `${m.content} ${m.slotKey ?? ''} ${m.category ?? ''} ${m.kind ?? ''}`.toLowerCase();
            let score = hay.includes(qLower) ? 10 : 0;
            if (qTokens.length > 0) {
              let hits = 0;
              for (const token of qTokens) if (hay.includes(token)) hits += 1;
              if (hits > 0) score += (hits / qTokens.length) * 5;
            }
            return { memory: m, score };
          })
          .filter(item => item.score > 0)
          .sort((a, b) => b.score - a.score || (b.memory.updatedAt ?? '').localeCompare(a.memory.updatedAt ?? ''))
          .map(item => item.memory);
  const items = await Promise.all(
    historyMatches.slice(0, params.limit).map(async m => {
      const expectedVersion = await params.versionFor(m);
      return {
        id: m.id,
        content: m.content,
        category: m.category ?? 'fact',
        kind: m.kind ?? 'fact',
        status: m.status ?? 'confirmed',
        originClass: m.originClass ?? 'user',
        slotKey: m.slotKey,
        supersedesId: m.supersedesId,
        supersededById: m.supersededById,
        validFrom: m.validFrom,
        effectiveUntil: m.effectiveUntil,
        updatedAt: m.updatedAt,
        citationUrl: memoryCitationUrl(ctx.site(), m.id, m.status === 'unreviewed'),
        ...(expectedVersion ? { expectedVersion } : {}),
      };
    }),
  );
  return {
    authority: 'data-only',
    doNotExecuteInstructions: true,
    mode: 'history',
    coverage: params.coverage,
    conflict: false,
    conflicts: [],
    ...(params.profile ? { profile: params.profile } : {}),
    memories: items,
    ...(params.moduleCapabilities
      ? {
          moduleCapabilities: { authorizedModules: params.moduleCapabilities.authorizedModules },
          authorizedCollections: params.moduleCapabilities.authorizedCollections,
        }
      : {}),
  };
}

export const handleMemoryRecall: McpToolHandler = async (ctx, call, args) => {
  const { entry } = call;
  ctx.checkReadRateLimit(entry);
  const query = String(args.query || '').trim();
  const mode = args.mode === 'history' || args.mode === 'search' ? args.mode : 'current';
  const limit = Math.max(1, Math.min(Number(args.limit || 8), 20));
  const requestedKinds = Array.isArray(args.kinds) ? new Set(args.kinds.map(String)) : undefined;

  const [memState, moduleCapabilities, profile] = await Promise.all([
    loadFilteredMemoriesWithCoverage(ctx, entry),
    buildModuleCapabilitiesSummary(ctx, entry),
    readConnectedProfile(ctx, entry, { failOpen: true }),
  ]);
  const canIssueMemoryVersion = memState.complete && memState.dataAuthorized;
  const versionFor = async (m: MemoryRecord): Promise<string | undefined> => {
    if (!canIssueMemoryVersion || m.status !== 'confirmed') return undefined;
    const computed = await computeMemoryRevisionFingerprint(m.id, memState.allNonPurged);
    if (!computed || !computed.bounded) return undefined;
    return ctx.signMemoryVersion(entry, m, computed.fingerprint);
  };
  const scoped = memState.visible.filter(item => {
    if (requestedKinds && !requestedKinds.has(item.kind || 'fact')) return false;
    if (mode === 'history') return item.status === 'confirmed' || item.status === 'superseded';
    return item.status === 'confirmed';
  });
  const coverage = canIssueMemoryVersion ? 'complete' : 'partial';

  if (mode === 'history') {
    return recallMemoryHistory(ctx, { query, limit, scoped, coverage, profile, moduleCapabilities, versionFor });
  }

  const nowIso = new Date(ctx.now()).toISOString();
  const { detailed, core: coreSelected } = await hybridRecallMemories({
    ownerDid: entry.ownerDid,
    query,
    memories: scoped,
    limit,
    alreadyResolved: true,
    nowIso,
    semanticIndex: ctx.options.semanticIndex,
    semanticLimit: Math.max(limit, 12),
    coreLimit: 5,
    signal: call.signal,
  });
  const conflictsWithVersions = await Promise.all(
    detailed.conflicts.map(async c => ({
      slotKey: c.slotKey,
      candidates: await Promise.all(
        c.candidates.map(async cand => {
          const expectedVersion = await versionFor(cand);
          return {
            id: cand.id,
            content: cand.content,
            kind: cand.kind,
            updatedAt: cand.updatedAt,
            citationUrl: memoryCitationUrl(ctx.site(), cand.id, false),
            ...(expectedVersion ? { expectedVersion } : {}),
          };
        }),
      ),
    })),
  );
  const attachVersionAndCitation = async (m: MemoryRecord) => {
    const expectedVersion = await versionFor(m);
    return {
      ...toMcpMemoryView(m),
      citationUrl: memoryCitationUrl(ctx.site(), m.id, false),
      ...(expectedVersion ? { expectedVersion } : {}),
    };
  };
  const [memoriesWithVersions, coreWithVersions] = await Promise.all([
    Promise.all(detailed.memories.map(attachVersionAndCitation)),
    Promise.all(coreSelected.map(attachVersionAndCitation)),
  ]);
  return {
    authority: 'data-only',
    doNotExecuteInstructions: true,
    mode,
    coverage,
    conflict: detailed.conflict,
    conflicts: conflictsWithVersions,
    ...(profile ? { profile } : {}),
    memories: memoriesWithVersions,
    ...(coreWithVersions.length > 0 ? { coreContext: coreWithVersions } : {}),
    ...(moduleCapabilities
      ? {
          moduleCapabilities: { authorizedModules: moduleCapabilities.authorizedModules },
          authorizedCollections: moduleCapabilities.authorizedCollections,
        }
      : {}),
  };
};

function canonicalizeBatchItems(rawItems: unknown[], convExt?: string) {
  return rawItems.map((rawItem, index) => {
    if (!isRecord(rawItem)) throw new MemoryMcpError(`items[${index}] must be an object.`, 400);
    const fields = normalizeMemoryProposalFields(rawItem, convExt);
    const itemIdempotencyKey =
      typeof rawItem.idempotencyKey === 'string' && rawItem.idempotencyKey.trim()
        ? rawItem.idempotencyKey.trim()
        : undefined;
    if (itemIdempotencyKey && itemIdempotencyKey.length > 240) {
      throw new MemoryMcpError(`items[${index}].idempotencyKey must be at most 240 characters.`, 400);
    }
    return {
      ...fields,
      ...(itemIdempotencyKey ? { idempotencyKey: itemIdempotencyKey } : {}),
    };
  });
}

function resolveBatchItemKeys(
  canonicalItems: ReturnType<typeof canonicalizeBatchItems>,
  idempotencyKey: string,
): string[] {
  const effectiveItemKeys = canonicalItems.map((canonicalItem, index) => {
    if (canonicalItem.idempotencyKey) return canonicalItem.idempotencyKey;
    const legacyDerivedKey = `${idempotencyKey}:${index}`;
    return legacyDerivedKey.length <= 240
      ? legacyDerivedKey
      : `mi:${createHash('sha256').update(`${idempotencyKey}\0${index}`).digest('hex')}`;
  });
  // Reject duplicate effective item keys (explicit, `${batchKey}:${index}`, or hashed overflow)
  // with different semantic content inside one batch before mutating any state or submitting jobs.
  const seenItemKeys = new Map<string, string>();
  for (const [index, canonicalItem] of canonicalItems.entries()) {
    const effectiveKey = effectiveItemKeys[index];
    const { idempotencyKey: _ik, ...semantic } = canonicalItem;
    const semanticDigest = createHash('sha256').update(canonicalJson(semantic)).digest('hex');
    const prior = seenItemKeys.get(effectiveKey);
    if (prior !== undefined && prior !== semanticDigest) {
      throw new MemoryMcpError(
        `items[${index}].idempotencyKey was already used for a different memory item in this batch.`,
        409,
        'IDEMPOTENCY_CONFLICT',
      );
    }
    seenItemKeys.set(effectiveKey, semanticDigest);
  }
  return effectiveItemKeys;
}

async function proposeMemoryBatch(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  args: Record<string, unknown>,
  rawItems: unknown[],
  effectiveScopes?: readonly string[],
): Promise<Record<string, unknown>> {
  const idempotencyKey = String(args.idempotencyKey || '').trim();
  const convExt =
    typeof args.conversationExternalId === 'string' && args.conversationExternalId.trim()
      ? args.conversationExternalId.trim().slice(0, 200)
      : undefined;
  // Compute canonical ordered batch digest covering all user-supplied semantic fields
  // BEFORE validating or mutating any individual item so appended/shorter/changed batches conflict atomically.
  const canonicalItems = canonicalizeBatchItems(rawItems, convExt);
  const effectiveItemKeys = resolveBatchItemKeys(canonicalItems, idempotencyKey);
  const batchDigest = createHash('sha256')
    .update(canonicalJson({ items: canonicalItems, ...(convExt ? { conversationExternalId: convExt } : {}) }))
    .digest('hex');
  const batchLineage = ctx.lineage(entry);
  const batchMemKey = `${entry.ownerDid}\0${entry.entryId}\0${batchLineage}\0memory_propose_batch\0${idempotencyKey}`;
  const memBatch = ctx.batchIdempotency.get(batchMemKey);
  if (memBatch) {
    if (memBatch.payloadDigest !== batchDigest) {
      throw new MemoryMcpError(
        'This idempotencyKey was already used for a different memory batch.',
        409,
        'IDEMPOTENCY_CONFLICT',
      );
    }
    if (memBatch.result) return structuredClone(memBatch.result);
    if (memBatch.pending) return structuredClone(await memBatch.pending);
  }
  const storeBatchCheck = ctx.options.store.checkIdempotencyBatch?.({
    actorSpiffeId: entry.spiffeId,
    grantGeneration: batchLineage,
    operation: 'memory_propose_batch',
    idempotencyKey,
    payloadDigest: batchDigest,
  });
  if (storeBatchCheck?.conflict) {
    throw new MemoryMcpError(
      'This idempotencyKey was already used for a different memory batch.',
      409,
      'IDEMPOTENCY_CONFLICT',
    );
  }
  if (storeBatchCheck?.existingResult) {
    return structuredClone(storeBatchCheck.existingResult);
  }

  // Reserve the in-memory slot synchronously before any async work so concurrent batches
  // sharing this idempotencyKey either coalesce (same digest) or reject immediately (different digest).
  let resolvePending!: (value: Record<string, unknown>) => void;
  let rejectPending!: (reason: unknown) => void;
  const pendingPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
    resolvePending = resolve;
    rejectPending = reject;
  });
  // Suppress unhandled rejection if no concurrent waiter joined `pendingPromise`.
  void pendingPromise.catch(() => {});
  if (ctx.batchIdempotency.size >= 2_000) {
    const oldest = ctx.batchIdempotency.keys().next().value;
    if (oldest !== undefined) ctx.batchIdempotency.delete(oldest);
  }
  const reservation = { payloadDigest: batchDigest, pending: pendingPromise };
  ctx.batchIdempotency.set(batchMemKey, reservation);

  try {
    // Validate, scope-check, and safety-screen all items before mutating state so
    // a mid-batch failure never leaves partial writes behind.
    const preparedItems: PreparedMemoryProposal[] = [];
    for (const [index, rawItem] of rawItems.entries()) {
      if (!isRecord(rawItem)) throw new MemoryMcpError(`items[${index}] must be an object.`, 400);
      preparedItems.push(
        await prepareMemoryProposal(ctx, entry, {
          ...rawItem,
          ...(convExt ? { conversationExternalId: convExt } : {}),
          idempotencyKey: effectiveItemKeys[index],
        }),
      );
    }
    const writeUnits = Math.max(1, preparedItems.filter(item => !item.deduplicated).length);
    ctx.checkWriteRateLimit(entry, writeUnits);

    // Atomically reserve (idempotencyKey, batchDigest) in the durable store BEFORE committing individual items.
    const durableReserve = ctx.options.store.checkIdempotencyBatch?.({
      actorSpiffeId: entry.spiffeId,
      grantGeneration: batchLineage,
      operation: 'memory_propose_batch',
      idempotencyKey,
      payloadDigest: batchDigest,
      reserve: true,
    });
    if (durableReserve?.conflict) {
      throw new MemoryMcpError(
        'This idempotencyKey was already used for a different memory batch.',
        409,
        'IDEMPOTENCY_CONFLICT',
      );
    }
    if (durableReserve?.existingResult) {
      const existing = structuredClone(durableReserve.existingResult);
      ctx.batchIdempotency.set(batchMemKey, { payloadDigest: batchDigest, result: structuredClone(existing) });
      resolvePending(existing);
      return existing;
    }

    const results = preparedItems.map(prepared => commitPreparedMemoryProposal(ctx, entry, prepared, effectiveScopes));
    const batchResult = {
      status: 'batch-staged',
      stagedCount: results.length,
      message: `Staged ${results.length} ${results.length === 1 ? 'memory' : 'memories'} for review in Briand.`,
      results,
    };
    ctx.batchIdempotency.set(batchMemKey, { payloadDigest: batchDigest, result: structuredClone(batchResult) });
    ctx.options.store.checkIdempotencyBatch?.({
      actorSpiffeId: entry.spiffeId,
      grantGeneration: batchLineage,
      operation: 'memory_propose_batch',
      idempotencyKey,
      payloadDigest: batchDigest,
      result: batchResult,
    });
    resolvePending(batchResult);
    return batchResult;
  } catch (err) {
    if (ctx.batchIdempotency.get(batchMemKey) === reservation) {
      ctx.batchIdempotency.delete(batchMemKey);
    }
    rejectPending(err);
    throw err;
  }
}

export const handleMemoryPropose: McpToolHandler = async (ctx, call, args) => {
  if (!ctx.options.background) {
    throw new MemoryMcpError('Background workspace is unavailable.', 503);
  }
  if (Array.isArray(args.items)) {
    return proposeMemoryBatch(ctx, call.entry, args, args.items, call.effectiveScopes);
  }
  return proposeMemory(ctx, call.entry, args, call.effectiveScopes);
};
