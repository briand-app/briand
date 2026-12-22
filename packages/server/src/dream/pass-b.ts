import {
  detectSlotConflicts,
  normalizeSlotKey,
  recallMemoriesDetailed,
  sanitizeMemoryEntities,
  sanitizeMemoryKeywords,
  type MemoryEvidence,
  type MemoryRecord,
  type MemorySlotConflict,
} from '@briand/shared/memory';
import { isRecord } from '@briand/shared/record-schema';
import type { TraceUsage } from '@briand/shared/traces';
import { parseGeneratedJson } from '../capture-service.js';
import { InferenceError } from '../inference.js';
import { withUsageScope } from '../usage-meter.js';
import {
  PASS_B_SYSTEM,
  clampConfidence,
  clampSalience,
  extractNumbers,
  mergeUsage,
  normalizeText,
  unionEvidence,
  validIsoDate,
} from './helpers.js';
import {
  MAX_ACTIVE_MEMORIES_IN_PROMPT,
  MAX_PROMPT_BYTES,
  type DreamContext,
  type DreamPassBResult,
  type StructuredSummary,
} from './types.js';

async function applyMerges(dream: DreamContext, rawMerges: unknown): Promise<void> {
  const { ledger, effectiveMode, traceId } = dream;
  const merges = Array.isArray(rawMerges) ? rawMerges : [];
  for (const [idx, merge] of merges.slice(0, 12).entries()) {
    if (!isRecord(merge) || typeof merge.keepId !== 'string' || !Array.isArray(merge.mergeIds)) continue;
    const keep = ledger.activeById.get(merge.keepId);
    if (!keep) continue;
    const mergeTargets = merge.mergeIds
      .filter((id): id is string => typeof id === 'string' && id !== keep.id && ledger.activeById.has(id))
      .map(id => ledger.activeById.get(id)!);
    if (!mergeTargets.length) continue;

    // Anti-MINJA guard: never let an agent/external memory absorb a user-origin confirmed memory.
    if (keep.originClass !== 'user' && mergeTargets.some(m => m.originClass === 'user' && m.status === 'confirmed')) {
      continue;
    }
    const mergedContent =
      typeof merge.mergedContent === 'string' && merge.mergedContent.trim().length >= 5
        ? merge.mergedContent.trim().slice(0, 1500)
        : keep.content;
    if (!(await ledger.screenText(mergedContent))) continue;

    const keepIsUserConfirmed = keep.originClass === 'user' && keep.status === 'confirmed';
    const touchesProtectedRule = [keep, ...mergeTargets].some(
      m => m.originClass === 'user' && m.status === 'confirmed' && (m.kind === 'constraint' || m.kind === 'decision'),
    );
    const absorbsUntrustedTarget =
      keepIsUserConfirmed && mergeTargets.some(m => m.originClass !== 'user' || m.status !== 'confirmed');
    const contentChanged = normalizeText(mergedContent) !== normalizeText(keep.content);
    const numbersChanged =
      keepIsUserConfirmed &&
      JSON.stringify(extractNumbers(keep.content)) !== JSON.stringify(extractNumbers(mergedContent));
    const touchesPendingProposal = [keep, ...mergeTargets].some(m => m.status === 'unreviewed');
    const mustStageMergeForReview =
      effectiveMode === 'review' ||
      touchesPendingProposal ||
      (contentChanged && (touchesProtectedRule || absorbsUntrustedTarget)) ||
      numbersChanged;

    if (mustStageMergeForReview) {
      ledger.actions.push({
        type: 'staged_review',
        memoryId: keep.id,
        supersededMemoryIds: mergeTargets.map(m => m.id),
        content: mergedContent,
        previousContent: keep.content,
        reason:
          effectiveMode === 'review'
            ? typeof merge.reason === 'string'
              ? merge.reason.slice(0, 240)
              : 'Duplicate memories could be merged.'
            : 'Merge proposes changing a confirmed rule, numeric value, or unverified text — review before applying.',
        applied: false,
      });
      continue;
    }

    const mergedEvidence = unionEvidence([keep.evidence, ...mergeTargets.map(m => m.evidence)]);
    const mergedKeywords = sanitizeMemoryKeywords([
      ...(keep.keywords ?? []),
      ...mergeTargets.flatMap(m => m.keywords ?? []),
      ...(Array.isArray(merge.keywords) ? merge.keywords : []),
    ]);
    const mergedEntities = sanitizeMemoryEntities([
      ...(keep.entities ?? []),
      ...mergeTargets.flatMap(m => m.entities ?? []),
    ]);
    const slotKey = normalizeSlotKey(merge.slotKey) ?? keep.slotKey;
    const salience = clampSalience(merge.salience);

    const updated = await ledger.updateAndTrack(
      keep,
      {
        content: mergedContent,
        ...(slotKey ? { slotKey } : {}),
        evidence: mergedEvidence,
        mergedFromIds: [...new Set([...(keep.mergedFromIds ?? []), ...mergeTargets.map(m => m.id)])],
        ...(mergedKeywords ? { keywords: mergedKeywords } : {}),
        ...(mergedEntities ? { entities: mergedEntities } : {}),
        ...(salience !== undefined ? { salience } : {}),
      },
      `dream:${traceId}:merge-keep:${idx}:${keep.id}`,
    );
    if (!updated) continue;

    for (const dup of mergeTargets) {
      await ledger.archiveMemory(
        dup,
        { reason: 'merged', supersededById: keep.id },
        `dream:${traceId}:merge-dup:${idx}:${dup.id}`,
      );
    }
    ledger.actions.push({
      type: 'merged',
      memoryId: keep.id,
      supersededMemoryIds: mergeTargets.map(m => m.id),
      content: mergedContent,
      previousContent: keep.content,
      slotKey: updated.slotKey,
      reason:
        typeof merge.reason === 'string'
          ? merge.reason.slice(0, 240)
          : `Merged ${mergeTargets.length} duplicate memory record(s).`,
      applied: true,
    });
  }
}

async function applyReconciliations(
  dream: DreamContext,
  rawReconciliations: unknown,
  structuredSummaries: readonly StructuredSummary[],
): Promise<void> {
  const { ledger, effectiveMode, traceId, nowIso } = dream;
  const recordSummaryMap = new Map(structuredSummaries.map(r => [r.recordId, r]));
  const reconciliations = Array.isArray(rawReconciliations) ? rawReconciliations : [];

  for (const [idx, rec] of reconciliations.slice(0, 12).entries()) {
    if (!isRecord(rec) || typeof rec.targetId !== 'string' || typeof rec.newContent !== 'string') continue;
    const target = ledger.activeById.get(rec.targetId);
    if (!target) continue;
    const newContent = rec.newContent.trim();
    if (
      newContent.length < 5 ||
      newContent.length > 1500 ||
      normalizeText(newContent) === normalizeText(target.content)
    ) {
      continue;
    }
    if (!(await ledger.screenText(newContent))) continue;

    const backingRecord = typeof rec.recordId === 'string' ? recordSummaryMap.get(rec.recordId) : undefined;
    const confidence = clampConfidence(rec.confidence, 0.7);
    const isProtectedConstraint =
      target.originClass === 'user' && target.status === 'confirmed' && target.kind === 'constraint';
    // Anti-MINJA guard: never auto-overwrite user-confirmed constraints, and require verified structured-record backing + high confidence for auto-reconciliation.
    const canAutoApply =
      effectiveMode === 'auto' &&
      target.status === 'confirmed' &&
      confidence >= 0.85 &&
      Boolean(backingRecord) &&
      !isProtectedConstraint;

    const reason =
      typeof rec.reason === 'string' ? rec.reason.slice(0, 240) : 'Updated memory to match latest records.';
    const slotKey = normalizeSlotKey(rec.slotKey) ?? target.slotKey;
    const expiresAt = validIsoDate(rec.expiresAt);
    const evidence: MemoryEvidence[] = backingRecord
      ? [
          {
            recordId: backingRecord.recordId,
            protocol: backingRecord.module,
            excerpt: `${backingRecord.label}: ${backingRecord.title}`.slice(0, 300),
          },
        ]
      : [];

    if (canAutoApply) {
      const successor: Omit<MemoryRecord, 'id'> = {
        content: newContent,
        category: target.category ?? 'fact',
        kind: target.kind ?? 'fact',
        status: 'confirmed',
        originClass: target.originClass ?? 'user',
        ...(slotKey ? { slotKey } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(target.keywords ? { keywords: target.keywords } : {}),
        // Keep inverse-dependency/v1 acyclic: supersedesId links to target, NEVER evidence.
        supersedesId: target.id,
        evidence,
        validFrom: nowIso,
        consolidationId: traceId,
        lastConsolidatedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const created = await ledger.commitAndTrack(successor, `dream:${traceId}:reconcile-new:${idx}`);
      await ledger.archiveMemory(
        target,
        { reason: 'reconciled', supersededById: created.recordId },
        `dream:${traceId}:reconcile-old:${idx}:${target.id}`,
      );
      ledger.activeById.delete(target.id);
      ledger.actions.push({
        type: 'reconciled',
        memoryId: created.recordId,
        supersededMemoryIds: [target.id],
        content: newContent,
        previousContent: target.content,
        slotKey: successor.slotKey,
        reason,
        applied: true,
      });
    } else {
      // Stage as unreviewed agent suggestion without mutating or superseding the user's confirmed memory.
      const suggestion: Omit<MemoryRecord, 'id'> = {
        content: newContent,
        category: target.category ?? 'fact',
        kind: target.kind ?? 'fact',
        status: 'unreviewed',
        originClass: 'agent',
        ...(slotKey ? { slotKey } : {}),
        evidence,
        validFrom: nowIso,
        consolidationId: traceId,
        lastConsolidatedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const created = await ledger.commitAndTrack(suggestion, `dream:${traceId}:reconcile-review:${idx}`);
      ledger.actions.push({
        type: 'staged_review',
        memoryId: created.recordId,
        content: newContent,
        previousContent: target.content,
        slotKey: suggestion.slotKey,
        reason: `${reason} (Needs review before replacing existing memory.)`,
        applied: false,
      });
    }
  }
}

async function applyArchivals(dream: DreamContext, rawArchivals: unknown): Promise<void> {
  const { ledger, effectiveMode, traceId } = dream;
  const archivals = Array.isArray(rawArchivals) ? rawArchivals : [];
  for (const [idx, arch] of archivals.slice(0, 12).entries()) {
    if (!isRecord(arch) || typeof arch.memoryId !== 'string') continue;
    const target = ledger.activeById.get(arch.memoryId);
    if (!target || target.status !== 'confirmed') continue;
    // Never auto-archive decisions or constraints via LLM archival suggestion.
    if (target.kind === 'decision' || target.kind === 'constraint') continue;
    const reason = typeof arch.reason === 'string' ? arch.reason.slice(0, 240) : 'Temporary fact is no longer current.';
    if (effectiveMode === 'auto') {
      const archived = await ledger.archiveMemory(
        target,
        { reason: 'expired' },
        `dream:${traceId}:archive:${idx}:${target.id}`,
      );
      if (!archived) continue;
      ledger.actions.push({
        type: 'archived',
        memoryId: target.id,
        previousContent: target.content,
        slotKey: target.slotKey,
        reason,
        applied: true,
      });
    } else {
      ledger.actions.push({
        type: 'staged_review',
        memoryId: target.id,
        content: target.content,
        reason: `Suggested archive: ${reason}`,
        applied: false,
      });
    }
  }
}

function collectConflicts(
  dream: DreamContext,
  slotConflicts: readonly MemorySlotConflict[],
  rawConflicts: unknown,
): void {
  const { ledger } = dream;
  const reportedConflicts = Array.isArray(rawConflicts) ? rawConflicts : [];
  const seenConflictSlots = new Set<string>();
  for (const conflict of slotConflicts) {
    seenConflictSlots.add(conflict.slotKey);
    ledger.actions.push({
      type: 'flagged_conflict',
      slotKey: conflict.slotKey,
      supersededMemoryIds: conflict.candidates.map(c => c.id),
      reason: `Conflicting active memories in slot "${conflict.slotKey}" — choose which one to keep.`,
      applied: false,
    });
  }
  for (const item of reportedConflicts.slice(0, 8)) {
    if (!isRecord(item) || typeof item.note !== 'string') continue;
    const slotKey = normalizeSlotKey(item.slotKey);
    if (slotKey && seenConflictSlots.has(slotKey)) continue;
    ledger.actions.push({
      type: 'flagged_conflict',
      ...(slotKey ? { slotKey } : {}),
      ...(Array.isArray(item.memoryIds)
        ? { supersededMemoryIds: item.memoryIds.filter((x): x is string => typeof x === 'string').slice(0, 4) }
        : {}),
      reason: item.note.slice(0, 240),
      applied: false,
    });
  }
}

/** Pass C: MemDream Lexical Self-Probing (0 extra LLM calls!). */
async function runLexicalProbes(
  dream: DreamContext,
  rawProbes: unknown,
): Promise<{ probesRun: number; probesMissed: number }> {
  const { ledger, effectiveMode, traceId } = dream;
  const probes = Array.isArray(rawProbes) ? rawProbes : [];
  const currentActive = [...ledger.activeById.values()];
  let probesRun = 0;
  let probesMissed = 0;

  for (const [idx, probe] of probes.slice(0, 8).entries()) {
    if (!isRecord(probe) || typeof probe.memoryId !== 'string' || typeof probe.query !== 'string') continue;
    const target = ledger.activeById.get(probe.memoryId);
    if (!target || target.status !== 'confirmed') continue;
    const query = probe.query.trim();
    if (query.length < 3 || query.length > 300) continue;
    probesRun += 1;

    const beforeRecall = recallMemoriesDetailed(query, currentActive, 5, {
      alreadyResolved: true,
      confirmedOnly: true,
    });
    if (beforeRecall.memories.some(m => m.id === target.id)) continue;
    probesMissed += 1;

    const candidateKeywords = sanitizeMemoryKeywords([
      ...(target.keywords ?? []),
      ...(Array.isArray(probe.keywords) ? probe.keywords : []),
      ...query
        .split(/\s+/)
        .filter(w => w.length >= 3)
        .slice(0, 6),
    ]);
    if (!candidateKeywords || candidateKeywords.length === (target.keywords?.length ?? 0)) continue;
    if (!(await ledger.screenText(candidateKeywords.join(' ')))) continue;

    // Verify the enriched keywords actually fix the lexical blind spot!
    const candidateRecord: MemoryRecord = { ...target, keywords: candidateKeywords };
    const testList = currentActive.map(m => (m.id === target.id ? candidateRecord : m));
    const afterRecall = recallMemoriesDetailed(query, testList, 5, { alreadyResolved: true, confirmedOnly: true });
    if (!afterRecall.memories.some(m => m.id === target.id)) continue;

    if (effectiveMode === 'review') {
      ledger.actions.push({
        type: 'staged_review',
        memoryId: target.id,
        content: target.content,
        keywords: candidateKeywords,
        reason: `Suggested recall index terms for query "${query.slice(0, 80)}" (review before applying).`,
        applied: false,
      });
      continue;
    }

    const updated = await ledger.updateAndTrack(
      target,
      { keywords: candidateKeywords },
      `dream:${traceId}:enrich:${idx}:${target.id}`,
    );
    if (!updated) continue;
    ledger.actions.push({
      type: 'enriched',
      memoryId: target.id,
      content: target.content,
      keywords: candidateKeywords,
      reason: `Added recall index terms for query "${query.slice(0, 80)}".`,
      applied: true,
    });
  }

  return { probesRun, probesMissed };
}

/** Entity Linking (0 extra LLM calls — rides along in Pass B). */
async function applyEntityLinks(dream: DreamContext, rawEntityLinks: unknown): Promise<void> {
  const { ledger, effectiveMode, traceId } = dream;
  const entityLinks = Array.isArray(rawEntityLinks) ? rawEntityLinks : [];
  for (const [idx, link] of entityLinks.slice(0, 20).entries()) {
    if (!isRecord(link) || typeof link.memoryId !== 'string' || !Array.isArray(link.entities)) continue;
    const target = ledger.activeById.get(link.memoryId);
    if (!target || target.status !== 'confirmed') continue;
    const existingEntities = target.entities ?? [];
    const mergedEntities = sanitizeMemoryEntities([...existingEntities, ...link.entities]);
    if (!mergedEntities || mergedEntities.length <= existingEntities.length) continue;
    const added = mergedEntities.filter(ent => !existingEntities.includes(ent));
    if (!added.length) continue;
    if (!(await ledger.screenText(added.join(' ')))) continue;
    if (effectiveMode === 'review') continue;

    const updated = await ledger.updateAndTrack(
      target,
      { entities: mergedEntities },
      `dream:${traceId}:entities:${idx}:${target.id}`,
    );
    if (!updated) continue;
    ledger.actions.push({
      type: 'enriched',
      memoryId: target.id,
      content: target.content,
      reason: `Linked entities: ${added.slice(0, 6).join(', ')}.`,
      applied: true,
    });
  }
}

/** Pass B: Cross-Memory & Structured-Record Reconciliation, Pass C Lexical Self-Probing, and Entity Linking. */
export async function runPassBReconciliation(
  dream: DreamContext,
  structuredSummaries: readonly StructuredSummary[],
): Promise<DreamPassBResult> {
  const { owner, traceId, nowIso, jobContext, inference, ledger } = dream;
  const activeForPassB = [...ledger.activeById.values()];
  if (activeForPassB.length === 0) {
    return { probesRun: 0, probesMissed: 0 };
  }

  jobContext.checkpoint('reconciling', { memories: activeForPassB.length, records: structuredSummaries.length });
  const slotConflicts = detectSlotConflicts(activeForPassB, undefined, { alreadyResolved: true });
  const promptMemories = activeForPassB.slice(0, MAX_ACTIVE_MEMORIES_IN_PROMPT).map(m => ({
    id: m.id,
    content: m.content.slice(0, 400),
    category: m.category,
    kind: m.kind,
    status: m.status,
    originClass: m.originClass,
    slotKey: m.slotKey,
    expiresAt: m.expiresAt,
    keywords: m.keywords,
    updatedAt: m.updatedAt,
  }));
  const passBPayloadObj = {
    today: nowIso.slice(0, 10),
    activeMemories: promptMemories,
    slotConflicts: slotConflicts.map(c => ({
      slotKey: c.slotKey,
      candidates: c.candidates.map(item => ({
        id: item.id,
        content: item.content.slice(0, 250),
        originClass: item.originClass,
        updatedAt: item.updatedAt,
      })),
    })),
    structuredRecords: structuredSummaries.slice(0, 60),
  };
  let passBPrompt = JSON.stringify(passBPayloadObj);
  if (Buffer.byteLength(passBPrompt) > MAX_PROMPT_BYTES) {
    passBPrompt = JSON.stringify({ ...passBPayloadObj, structuredRecords: structuredSummaries.slice(0, 20) }).slice(
      0,
      MAX_PROMPT_BYTES,
    );
  }

  let usage: TraceUsage | undefined;
  let modelUsed: string | undefined;
  let parsedB: Record<string, unknown> = {};
  try {
    const resB = await withUsageScope({ accountId: owner, operationId: `${traceId}:passB`, purpose: 'memory' }, () =>
      inference.generate({
        purpose: 'memory',
        system: PASS_B_SYSTEM,
        maxTokens: 2048,
        signal: jobContext.signal,
        prompt: passBPrompt,
      }),
    );
    usage = mergeUsage(usage, resB.usage);
    modelUsed ??= resB.model ?? inference.model;
    const parsed = parseGeneratedJson(resB.content);
    if (isRecord(parsed)) parsedB = parsed;
  } catch (error) {
    if (!(error instanceof InferenceError && error.status === 403)) throw error;
  }

  await applyMerges(dream, parsedB.merges);
  await applyReconciliations(dream, parsedB.reconciliations, structuredSummaries);
  await applyArchivals(dream, parsedB.archivals);
  collectConflicts(dream, slotConflicts, parsedB.conflicts);
  const { probesRun, probesMissed } = await runLexicalProbes(dream, parsedB.probes);
  await applyEntityLinks(dream, parsedB.entityLinks);

  return { usage, modelUsed, probesRun, probesMissed };
}
