import { createHash, randomUUID } from 'node:crypto';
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
import { canonicalJson } from '@briand/shared/record-schema';
import { matchesSearchQuery } from '@briand/shared/search-match';
import { withKeyedLock } from '../../async-lock.js';
import { runWithMeteringContext } from '../../inference.js';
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

async function prepareMemoryProposal(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  args: Record<string, unknown>,
): Promise<PreparedMemoryProposal> {
  const fields = normalizeMemoryProposalFields(args);
  const idempotencyKey = String(args.idempotencyKey || '').trim();
  if (!ctx.isMemoryScopeAllowed(entry, fields.kind)) {
    throw new MemoryMcpError(
      `Connector "${entry.clientId}" is not authorized for memory scope "${fields.kind}".`,
      403,
      'FORBIDDEN_SCOPE',
    );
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
  const conflictErr = () =>
    new MemoryMcpError(
      'This idempotencyKey was already used for a different memory proposal.',
      409,
      'IDEMPOTENCY_CONFLICT',
    );
  const replayed = ctx.findReplayableJob(entry, {
    kind: 'memory.propose',
    idempotencyKey,
    digestField: 'mcpPayloadDigest',
    digestValue: payloadDigest,
    checkBareKey: true,
    throwOnOwnerConflict: conflictErr,
    throwOnDigestMismatch: conflictErr,
  });
  if (replayed) return { deduplicated: true, existingJob: replayed.job, payloadDigest };

  const reviewedPredecessorVersion = fields.supersedesId
    ? await verifyPredecessorRevision(ctx, entry, {
        supersedesId: fields.supersedesId,
        kind: fields.kind,
        slotKey: fields.slotKey,
        expectedVersion: fields.expectedVersion,
      })
    : undefined;

  const excerpts = fields.evidence
    .map(ev => (typeof ev?.excerpt === 'string' ? ev.excerpt : undefined))
    .filter((ex): ex is string => ex !== undefined);
  for (const excerpt of excerpts) ctx.checkProposalTextSync(excerpt);
  ctx.checkProposalTextSync(fields.content);

  const [, contentSafety] = await Promise.all([
    Promise.all(excerpts.map(excerpt => ctx.screenProposalSafety(excerpt))),
    ctx.screenProposalSafety(fields.content),
  ]);
  const nowIso = new Date(ctx.now()).toISOString();
  return {
    deduplicated: false,
    idempotencyKey,
    payloadDigest,
    memoryInput: {
      content: fields.content,
      category: fields.category,
      kind: fields.kind,
      ...(fields.slotKey ? { slotKey: fields.slotKey } : {}),
      ...(fields.supersedesId ? { supersedesId: fields.supersedesId } : {}),
      ...(reviewedPredecessorVersion ? { reviewedPredecessorVersion } : {}),
      status: 'unreviewed',
      originClass: 'agent',
      evidence: fields.evidence,
      validFrom: nowIso,
      provenance: ctx.buildConnectorProvenance(entry, contentSafety.offlineQuarantined),
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  };
}

function commitPreparedMemoryProposal(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  prepared: PreparedMemoryProposal,
  effectiveScopes?: readonly string[],
): Record<string, unknown> {
  if (prepared.deduplicated) return { ...presentJobOutcome(ctx, prepared.existingJob), deduplicated: true };
  const {
    createdAt: _c,
    updatedAt: _u,
    validFrom: _v,
    provenance: originalProvenance,
    ...memory
  } = prepared.memoryInput;
  const { recordedAt: _r, grantGeneration: _g, ...actor } = originalProvenance!;
  const job = ctx.options.background!.submit(
    entry.ownerDid,
    'memory.propose',
    { memory: { ...memory, provenance: actor }, mcpPayloadDigest: prepared.payloadDigest },
    ctx.backgroundKey(entry, prepared.idempotencyKey),
    ctx.origin(entry, effectiveScopes),
  );
  return presentJobOutcome(ctx, job);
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
  const historyMatches =
    qLower === '*' || qLower === 'all'
      ? params.scoped
      : params.scoped
          .filter(m => matchesSearchQuery(params.query, [m.content, m.slotKey ?? '', m.category ?? '', m.kind ?? '']))
          .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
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

export const handleMemoryRecall: McpToolHandler = async (ctx, call, args) =>
  runWithMeteringContext(
    { taskId: `mcp-memory-recall-${randomUUID()}`, category: 'interactive', singleCall: true },
    () => executeMemoryRecall(ctx, call, args),
  );

const executeMemoryRecall: McpToolHandler = async (ctx, call, args) => {
  const { entry } = call;
  ctx.checkReadRateLimit(entry);
  const query = String(args.query || '').trim();
  const mode = args.mode === 'history' || args.mode === 'search' ? args.mode : 'current';
  const limit = Math.max(1, Math.min(Number(args.limit || 8), 20));
  const requestedKinds = Array.isArray(args.kinds) ? new Set(args.kinds.map(String)) : undefined;

  const [memState, profile] = await Promise.all([
    loadFilteredMemoriesWithCoverage(ctx, entry),
    readConnectedProfile(ctx, entry, { failOpen: true }),
  ]);
  const moduleCapabilities = buildModuleCapabilitiesSummary(entry);
  const canIssueMemoryVersion = memState.complete && memState.dataAuthorized;
  const versionFor = async (m: MemoryRecord): Promise<string | undefined> => {
    if (!canIssueMemoryVersion || m.status !== 'confirmed') return undefined;
    const computed = await computeMemoryRevisionFingerprint(m.id, memState.allNonPurged);
    if (!computed || !computed.bounded) return undefined;
    return ctx.signMemoryVersion(entry, m, computed.fingerprint);
  };
  const scoped = memState.visible.filter(item => {
    if (requestedKinds && !requestedKinds.has(item.kind || 'fact')) return false;
    return mode === 'history'
      ? item.status === 'confirmed' || item.status === 'superseded'
      : item.status === 'confirmed';
  });
  const coverage = canIssueMemoryVersion ? 'complete' : 'partial';

  if (mode === 'history') {
    return recallMemoryHistory(ctx, { query, limit, scoped, coverage, profile, moduleCapabilities, versionFor });
  }

  const { detailed, core: coreSelected } = await hybridRecallMemories({
    ownerDid: entry.ownerDid,
    query,
    memories: scoped,
    limit,
    alreadyResolved: true,
    nowIso: new Date(ctx.now()).toISOString(),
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

function resolveBatchItemKeys(
  canonicalItems: Array<ReturnType<typeof normalizeMemoryProposalFields> & { idempotencyKey?: string }>,
  idempotencyKey: string,
): string[] {
  const effectiveItemKeys = canonicalItems.map((canonicalItem, index) => {
    if (canonicalItem.idempotencyKey) return canonicalItem.idempotencyKey;
    const derived = `${idempotencyKey}:${index}`;
    return derived.length <= 240
      ? derived
      : `mi:${createHash('sha256').update(`${idempotencyKey}\0${index}`).digest('hex')}`;
  });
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
  rawItems: Array<Record<string, unknown>>,
  effectiveScopes?: readonly string[],
): Promise<Record<string, unknown>> {
  const idempotencyKey = String(args.idempotencyKey || '').trim();
  const convExt =
    typeof args.conversationExternalId === 'string' && args.conversationExternalId.trim()
      ? args.conversationExternalId.trim().slice(0, 200)
      : undefined;
  const canonicalItems = rawItems.map(rawItem => ({
    ...normalizeMemoryProposalFields(rawItem, convExt),
    ...(typeof rawItem.idempotencyKey === 'string' && rawItem.idempotencyKey.trim()
      ? { idempotencyKey: rawItem.idempotencyKey.trim() }
      : {}),
  }));
  const effectiveItemKeys = resolveBatchItemKeys(canonicalItems, idempotencyKey);
  const batchDigest = createHash('sha256')
    .update(canonicalJson({ items: canonicalItems, ...(convExt ? { conversationExternalId: convExt } : {}) }))
    .digest('hex');
  const batchLineage = ctx.lineage(entry);
  const batchLockKey = `${entry.ownerDid}\0${entry.entryId}\0${batchLineage}\0memory_propose_batch\0${idempotencyKey}`;
  const conflictError = () =>
    new MemoryMcpError(
      'This idempotencyKey was already used for a different memory batch.',
      409,
      'IDEMPOTENCY_CONFLICT',
    );
  const checkStoreBatch = (extra?: { reserve?: boolean; result?: Record<string, unknown> }) =>
    ctx.options.store.checkIdempotencyBatch?.({
      actorSpiffeId: entry.spiffeId,
      grantGeneration: batchLineage,
      operation: 'memory_propose_batch',
      idempotencyKey,
      payloadDigest: batchDigest,
      ...extra,
    });

  const inFlightDigest = ctx.batchInFlightDigests.get(batchLockKey);
  if (inFlightDigest && inFlightDigest !== batchDigest) throw conflictError();
  const isOwner = !inFlightDigest;
  if (isOwner) ctx.batchInFlightDigests.set(batchLockKey, batchDigest);

  return withKeyedLock(ctx.batchLocks, batchLockKey, async () => {
    try {
      const existing = checkStoreBatch();
      if (existing?.conflict) throw conflictError();
      if (existing?.existingResult) return structuredClone(existing.existingResult);

      const preparedItems: PreparedMemoryProposal[] = [];
      for (const [index, rawItem] of rawItems.entries()) {
        preparedItems.push(
          await prepareMemoryProposal(ctx, entry, {
            ...rawItem,
            ...(convExt ? { conversationExternalId: convExt } : {}),
            idempotencyKey: effectiveItemKeys[index],
          }),
        );
      }
      ctx.checkWriteRateLimit(entry, Math.max(1, preparedItems.filter(item => !item.deduplicated).length));

      const durableReserve = checkStoreBatch({ reserve: true });
      if (durableReserve?.conflict) throw conflictError();
      if (durableReserve?.existingResult) return structuredClone(durableReserve.existingResult);

      const results = preparedItems.map(prepared =>
        commitPreparedMemoryProposal(ctx, entry, prepared, effectiveScopes),
      );
      const batchResult: Record<string, unknown> = {
        status: 'batch-staged',
        stagedCount: results.length,
        message: `Staged ${results.length} ${results.length === 1 ? 'memory' : 'memories'} for review in Briand.`,
        results,
      };
      checkStoreBatch({ result: batchResult });
      return batchResult;
    } finally {
      if (isOwner && ctx.batchInFlightDigests.get(batchLockKey) === batchDigest) {
        ctx.batchInFlightDigests.delete(batchLockKey);
      }
    }
  });
}

export const handleMemoryPropose: McpToolHandler = async (ctx, call, args) =>
  runWithMeteringContext(
    { taskId: `mcp-memory-propose-${randomUUID()}`, category: 'interactive', singleCall: false },
    async () => {
      if (!ctx.options.background) throw new MemoryMcpError('Background workspace is unavailable.', 503);
      if (Array.isArray(args.items)) {
        return proposeMemoryBatch(
          ctx,
          call.entry,
          args,
          args.items as Array<Record<string, unknown>>,
          call.effectiveScopes,
        );
      }
      const prepared = await prepareMemoryProposal(ctx, call.entry, args);
      return commitPreparedMemoryProposal(ctx, call.entry, prepared, call.effectiveScopes);
    },
  );
