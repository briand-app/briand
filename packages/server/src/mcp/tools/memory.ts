import { createHash } from 'node:crypto';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import {
  computeMemoryRevisionFingerprint,
  MEMORY_CATEGORIES,
  MEMORY_KINDS,
  type MemoryCategory,
  type MemoryEvidence,
  type MemoryKind,
  type MemoryRecord,
  normalizeMemoryRecord,
  normalizeSlotKey,
} from '@briand/shared/memory';
import type { McpConnectedProfile } from '@briand/shared/profile-identity';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import { hybridRecallMemories } from '../../memory.js';
import { memoryCitationUrl } from '../presentation.js';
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
  | { deduplicated: true; existing: MemoryRecord; payloadDigest: string }
  | {
      deduplicated: false;
      idempotencyKey: string;
      dedupKey: string;
      payloadDigest: string;
      memoryInput: Omit<MemoryRecord, 'id'>;
      offlineQuarantined: boolean;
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
  const memState = await ctx.loadFilteredMemoriesWithCoverage(entry);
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

function parseMemoryProposalInput(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  args: Record<string, unknown>,
) {
  if (args.conversation !== undefined) {
    throw new MemoryMcpError(
      'Embedded transcripts in memory_propose are not supported. Call conversation_sync first with explicit consent, then pass conversationExternalId.',
      400,
      'EMBEDDED_CONVERSATION_FORBIDDEN',
    );
  }
  const content = String(args.content || '').trim();
  const idempotencyKey = String(args.idempotencyKey || '').trim();
  if (content.length < 5 || content.length > 1500 || !idempotencyKey || idempotencyKey.length > 240) {
    throw new MemoryMcpError('Provide content (5-1500 chars) and an idempotencyKey.', 400);
  }
  const kind: MemoryKind = (MEMORY_KINDS as readonly string[]).includes(String(args.kind))
    ? (args.kind as MemoryKind)
    : 'fact';
  if (!ctx.isMemoryScopeAllowed(entry, kind)) {
    throw new MemoryMcpError(
      `Connector "${entry.clientId}" is not authorized for memory scope "${kind}".`,
      403,
      'FORBIDDEN_SCOPE',
    );
  }
  const category: MemoryCategory = (MEMORY_CATEGORIES as readonly string[]).includes(String(args.category))
    ? (args.category as MemoryCategory)
    : DEFAULT_CATEGORY_BY_KIND[kind];
  const evidence: MemoryEvidence[] = Array.isArray(args.evidence)
    ? (args.evidence as MemoryEvidence[]).map(item => ({ ...item }))
    : [];
  const rawConvExt =
    typeof args.conversationExternalId === 'string' && args.conversationExternalId.trim()
      ? args.conversationExternalId.trim()
      : undefined;
  if (rawConvExt && rawConvExt.length > 160) {
    throw new MemoryMcpError('conversationExternalId must be at most 160 characters.', 400);
  }
  if (rawConvExt && ctx.options.background?.coordinator.jobs.isForgottenSource(entry.ownerDid, rawConvExt)) {
    throw new MemoryMcpError(
      'This conversation was forgotten. Start a new conversation before saving new information.',
      410,
      'SOURCE_FORGOTTEN',
    );
  }
  if (rawConvExt && !evidence.some(ev => ev.conversationId === rawConvExt)) {
    evidence.unshift({ conversationId: rawConvExt });
  }
  const slotKey = normalizeSlotKey(args.slotKey);
  const supersedesId =
    typeof args.supersedesId === 'string' && args.supersedesId.trim() ? args.supersedesId.trim() : undefined;
  const expectedVersion =
    typeof args.expectedVersion === 'string' && args.expectedVersion.trim() ? args.expectedVersion.trim() : undefined;
  if (expectedVersion && !supersedesId) {
    throw new MemoryMcpError('Provide supersedesId when passing expectedVersion.', 400);
  }
  const payloadDigest = computeMemoryProposalDigest({
    content,
    category,
    kind,
    slotKey,
    supersedesId,
    expectedVersion,
    evidence,
    conversationExternalId: rawConvExt,
  });
  return { content, idempotencyKey, kind, category, evidence, slotKey, supersedesId, expectedVersion, payloadDigest };
}

async function prepareMemoryProposal(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  args: Record<string, unknown>,
): Promise<PreparedMemoryProposal> {
  const parsed = parseMemoryProposalInput(ctx, entry, args);
  const { content, idempotencyKey, kind, category, evidence, slotKey, supersedesId, expectedVersion, payloadDigest } =
    parsed;

  const lineage = ctx.lineage(entry);
  const dedupKey = `${entry.ownerDid}\0${entry.entryId}\0${lineage}\0memory_propose\0${idempotencyKey}`;
  const cached = ctx.proposalIdempotency.get(dedupKey);
  if (cached) {
    if (cached.payloadDigest !== payloadDigest) {
      throw new MemoryMcpError(
        'This idempotencyKey was already used for a different memory proposal.',
        409,
        'IDEMPOTENCY_CONFLICT',
      );
    }
    return { deduplicated: true, existing: cached.record, payloadDigest };
  }
  const existing = ctx.options.store.findStagedMemoryByIdempotency?.(entry.spiffeId, idempotencyKey, {
    payloadDigest,
    grantGeneration: lineage,
  });
  if (existing) {
    return { deduplicated: true, existing, payloadDigest };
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
  return { deduplicated: false, idempotencyKey, dedupKey, payloadDigest, memoryInput, offlineQuarantined };
}

async function commitPreparedMemoryProposal(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  prepared: PreparedMemoryProposal,
  effectiveScopes?: readonly string[],
): Promise<Record<string, unknown>> {
  if (prepared.deduplicated) {
    return {
      status: 'staged-unreviewed',
      deduplicated: true,
      memory: normalizeMemoryRecord(prepared.existing),
    };
  }
  if (ctx.options.background) {
    const {
      createdAt: _created,
      updatedAt: _updated,
      validFrom: _valid,
      provenance: originalProvenance,
      ...memory
    } = prepared.memoryInput;
    const { recordedAt: _recorded, grantGeneration: _generation, ...actor } = originalProvenance!;
    const job = ctx.options.background.submit(
      entry.ownerDid,
      'memory.propose',
      { memory: { ...memory, provenance: actor } },
      ctx.backgroundKey(entry, prepared.idempotencyKey),
      ctx.origin(entry, effectiveScopes),
    );
    return ctx.presentJobOutcome(job);
  }
  const created = await ctx.options.store.createMemory(prepared.memoryInput, {
    idempotencyKey: prepared.idempotencyKey,
    actorSpiffeId: entry.spiffeId,
    grantGeneration: ctx.lineage(entry),
    payloadDigest: prepared.payloadDigest,
  });
  if (ctx.proposalIdempotency.size >= 2_000) {
    const oldest = ctx.proposalIdempotency.keys().next().value;
    if (oldest !== undefined) ctx.proposalIdempotency.delete(oldest);
  }
  ctx.proposalIdempotency.set(prepared.dedupKey, { record: created, payloadDigest: prepared.payloadDigest });

  return {
    status: 'staged-unreviewed',
    deduplicated: false,
    jevOfflineQuarantined: prepared.offlineQuarantined,
    ...(ctx.options.localMode
      ? {
          storageScope: 'local-draft-only',
          message: 'Saved as a local draft in SQLite (remains local; not yet reviewed in your Enbox wallet).',
        }
      : {}),
    memory: normalizeMemoryRecord(created),
  };
}

export async function proposeMemory(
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
  if (!query || query.length > 1000) {
    throw new MemoryMcpError('Provide a recall query between 1 and 1000 characters.', 400);
  }
  const mode = args.mode === 'history' || args.mode === 'search' ? args.mode : 'current';
  const limit = Math.max(1, Math.min(Number(args.limit || 8), 20));
  const requestedKinds = Array.isArray(args.kinds) ? new Set(args.kinds.map(String)) : undefined;

  const [memState, moduleCapabilities, profile] = await Promise.all([
    ctx.loadFilteredMemoriesWithCoverage(entry),
    ctx.buildModuleCapabilitiesSummary(entry),
    ctx.readConnectedProfile(entry, { failOpen: true }),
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
    const content = String(rawItem.content || '').trim();
    const kind: MemoryKind = (MEMORY_KINDS as readonly string[]).includes(String(rawItem.kind))
      ? (rawItem.kind as MemoryKind)
      : 'fact';
    const category: MemoryCategory = (MEMORY_CATEGORIES as readonly string[]).includes(String(rawItem.category))
      ? (rawItem.category as MemoryCategory)
      : DEFAULT_CATEGORY_BY_KIND[kind];
    const evidence: MemoryEvidence[] = Array.isArray(rawItem.evidence)
      ? (rawItem.evidence as MemoryEvidence[]).map(item => ({ ...item }))
      : [];
    const itemConvExt =
      typeof rawItem.conversationExternalId === 'string' && rawItem.conversationExternalId.trim()
        ? rawItem.conversationExternalId.trim().slice(0, 200)
        : convExt;
    if (itemConvExt && !evidence.some(ev => ev.conversationId === itemConvExt)) {
      evidence.unshift({ conversationId: itemConvExt });
    }
    const slotKey = normalizeSlotKey(rawItem.slotKey);
    const supersedesId =
      typeof rawItem.supersedesId === 'string' && rawItem.supersedesId.trim() ? rawItem.supersedesId.trim() : undefined;
    const expectedVersion =
      typeof rawItem.expectedVersion === 'string' && rawItem.expectedVersion.trim()
        ? rawItem.expectedVersion.trim()
        : undefined;
    const itemIdempotencyKey =
      typeof rawItem.idempotencyKey === 'string' && rawItem.idempotencyKey.trim()
        ? rawItem.idempotencyKey.trim()
        : undefined;
    if (itemIdempotencyKey && itemIdempotencyKey.length > 240) {
      throw new MemoryMcpError(`items[${index}].idempotencyKey must be at most 240 characters.`, 400);
    }
    return {
      content,
      category,
      kind,
      ...(slotKey ? { slotKey } : {}),
      ...(supersedesId ? { supersedesId } : {}),
      ...(expectedVersion ? { expectedVersion } : {}),
      ...(itemIdempotencyKey ? { idempotencyKey: itemIdempotencyKey } : {}),
      evidence,
      ...(itemConvExt ? { conversationExternalId: itemConvExt } : {}),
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
  if (!idempotencyKey || idempotencyKey.length > 240 || rawItems.length < 1 || rawItems.length > 20) {
    throw new MemoryMcpError('Provide 1-20 items and an idempotencyKey.', 400);
  }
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
    return structuredClone(memBatch.result);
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
  const results: Record<string, unknown>[] = [];
  for (const prepared of preparedItems) {
    results.push(await commitPreparedMemoryProposal(ctx, entry, prepared, effectiveScopes));
  }
  const batchResult = {
    status: 'batch-staged',
    stagedCount: results.length,
    message: `Staged ${results.length} ${results.length === 1 ? 'memory' : 'memories'} for review in Briand.`,
    results,
  };
  if (ctx.batchIdempotency.size >= 2_000) {
    const oldest = ctx.batchIdempotency.keys().next().value;
    if (oldest !== undefined) ctx.batchIdempotency.delete(oldest);
  }
  ctx.batchIdempotency.set(batchMemKey, { payloadDigest: batchDigest, result: structuredClone(batchResult) });
  ctx.options.store.checkIdempotencyBatch?.({
    actorSpiffeId: entry.spiffeId,
    grantGeneration: batchLineage,
    operation: 'memory_propose_batch',
    idempotencyKey,
    payloadDigest: batchDigest,
    result: batchResult,
  });
  return batchResult;
}

export const handleMemoryPropose: McpToolHandler = async (ctx, call, args) => {
  if (Array.isArray(args.items)) {
    return proposeMemoryBatch(ctx, call.entry, args, args.items, call.effectiveScopes);
  }
  return proposeMemory(ctx, call.entry, args, call.effectiveScopes);
};
