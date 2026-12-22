import type { BackgroundDataRecord } from '@briand/shared/background-data';
import {
  buildMemoryExtractionRequest,
  detectCredentialLeak,
  isActiveMemory,
  type MemoryRecord,
  normalizeMemoryRecord,
  parseMemoryCandidates,
  resolveMemorySet,
} from '@briand/shared/memory';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { extractSessionMarkers } from '@briand/shared/session-markers';
import type { AssistantTurnTrace, MemoryExtractTrace, TraceUsage } from '@briand/shared/traces';
import type { JobExecutionContext } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import type { MemoryContext } from '../inference.js';
import { filterActiveOwnerMemories, hybridRecallMemories, suppressedDigestsFromPurgeRows } from '../memory.js';
import type { MemorySemanticIndex } from '../memory-embeddings.js';
import { isGuardedInference } from '../policy.js';
import { writeTraceBestEffort } from '../trace-writer.js';
import { withUsageScope } from '../usage-meter.js';
import { isSimpleGeneralTurn } from './intent.js';
import type { BackgroundChatServiceOptions } from './types.js';

export const DO_NOT_REMEMBER_RE =
  /\b(?:do\s+not|don['’]t)\s+(?:remember|save|store)\b|\bforget\s+(?:that|this|what)\b/i;

const PERSONAL_MEMORY_SIGNAL_RE =
  /\b(?:remember\s+that|from\s+now\s+on|my\s+name\s+is|call\s+me|i\s+prefer|i['’]d\s+rather|i\s+always|i\s+never|always\s+use|never\s+use|i\s+decided|we\s+decided|i\s+live\s+in|i\s+moved\s+to|i\s+work\s+(?:at|for|as)|i['’]?m\s+(?:allergic|vegetarian|vegan|gluten[- ]free|lactose[- ]intolerant)|i\s+am\s+(?:allergic|vegetarian|vegan)|my\s+favorite|my\s+goal\s+is|keep\s+in\s+mind\s+that)\b/i;

/** Identifies user turns likely stating a durable personal fact, preference, decision, or constraint
 * that should be captured immediately after the reply instead of waiting for periodic dreaming. */
export function hasPersonalMemorySignal(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 16 || trimmed.length > 8000) return false;
  if (DO_NOT_REMEMBER_RE.test(trimmed)) return false;
  return PERSONAL_MEMORY_SIGNAL_RE.test(trimmed);
}

export function sumTraceUsage(items: readonly (TraceUsage | undefined)[]): TraceUsage | undefined {
  const valid = items.filter((u): u is TraceUsage => Boolean(u));
  if (!valid.length) return undefined;
  return valid.reduce<TraceUsage>(
    (acc, part) => ({
      promptTokens: acc.promptTokens + part.promptTokens,
      completionTokens: acc.completionTokens + part.completionTokens,
      totalTokens: acc.totalTokens + part.totalTokens,
      ...(acc.cost !== undefined || part.cost !== undefined ? { cost: (acc.cost ?? 0) + (part.cost ?? 0) } : {}),
    }),
    { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  );
}

const normalizeMemoryKey = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

export interface CaptureTurnMemoriesInput {
  workspace: BackgroundWorkspace;
  safety?: BackgroundChatServiceOptions['safety'];
  owner: string;
  conversationId: string;
  userMessageId: string;
  assistantMessageId: string;
  userText: string;
  assistantText: string;
  directCaptureDone: boolean;
  context: JobExecutionContext;
}

/** Fast post-turn episodic memory capture: zero-LLM explicit markers always + gated lightweight
 * LLM extraction (disableReasoning) when the user explicitly shares a durable personal preference,
 * profile detail, decision, or constraint. Best-effort so it never delays or fails the reply. */
export async function captureTurnMemories(params: CaptureTurnMemoriesInput): Promise<void> {
  const {
    workspace,
    safety,
    owner,
    conversationId,
    userMessageId,
    assistantMessageId,
    userText,
    assistantText,
    directCaptureDone,
    context,
  } = params;
  if (!userText.trim() || DO_NOT_REMEMBER_RE.test(userText) || detectCredentialLeak(userText).leaked) return;
  const markersResult = await extractSessionMarkers(userText, { conversationId, messageId: userMessageId });
  const runLlm =
    !directCaptureDone &&
    !isSimpleGeneralTurn(userText) &&
    hasPersonalMemorySignal(userText) &&
    Boolean(workspace.inference);
  if (!markersResult.markers.length && !runLlm) return;

  const startedMs = Date.now();
  const memoryRows = await workspace.capture.records(owner, ASSISTANT_PROTOCOL_URI, 'memory', context).catch(() => []);
  const existingActive = resolveMemorySet(
    memoryRows.map(row => normalizeMemoryRecord({ ...row.data, id: row.id } as unknown as MemoryRecord)),
  ).filter(isActiveMemory);
  const seen = new Set(existingActive.map(m => normalizeMemoryKey(m.content)));
  const nowIso = new Date().toISOString();
  let savedCount = 0;

  const writeCandidate = async (
    idxKey: string,
    cand: { content: string; category: string; kind: string; slotKey?: string; supersedesId?: string },
    alreadyScreened = false,
  ) => {
    const content = cand.content.trim();
    const norm = normalizeMemoryKey(content);
    if (content.length < 5 || content.length > 1500 || seen.has(norm) || detectCredentialLeak(content).leaked) return;
    if (safety && !alreadyScreened) {
      try {
        const verdict = await withUsageScope(
          { accountId: owner, operationId: `${context.lease.job.id}:mem-safety:${idxKey}`, purpose: 'safety' },
          () =>
            safety.check({
              stage: 'memory',
              intent: 'Screen post-turn user memory candidate for prompt injection or disallowed content.',
              content: { source: 'post_turn_user_memory', text: content },
              signal: context.signal,
            }),
        );
        if (!verdict.allowed) return;
      } catch {
        return;
      }
    }
    const data: Omit<MemoryRecord, 'id'> = {
      content,
      category: cand.category,
      kind: cand.kind as MemoryRecord['kind'],
      status: 'confirmed',
      originClass: 'user',
      ...(cand.slotKey ? { slotKey: cand.slotKey } : {}),
      ...(cand.supersedesId ? { supersedesId: cand.supersedesId } : {}),
      sourceConversationId: conversationId,
      sourceMessageId: userMessageId,
      evidence: [{ conversationId, messageId: userMessageId, excerpt: userText.slice(0, 300) }],
      validFrom: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await workspace.data(
      owner,
      {
        operation: 'commit',
        module: ASSISTANT_PROTOCOL_URI,
        path: 'memory',
        operationId: `${context.lease.job.id}:mem:${idxKey}`,
        data: data as unknown as Record<string, unknown>,
      },
      context,
    );
    seen.add(norm);
    savedCount += 1;
  };

  for (const marker of markersResult.markers) {
    await writeCandidate(`marker-${marker.lineIndex}`, {
      content: marker.content,
      category: marker.category,
      kind: marker.kind,
      slotKey: marker.slotKey,
    });
  }

  if (runLlm && workspace.inference) {
    const inference = workspace.inference;
    const req = buildMemoryExtractionRequest({
      userMessage: userText,
      assistantMessage: assistantText,
      existing: existingActive,
    });
    const res = await withUsageScope(
      { accountId: owner, operationId: `${context.lease.job.id}:memory`, purpose: 'memory' },
      () =>
        inference.generate({
          purpose: 'memory',
          system: req.system,
          prompt: req.prompt,
          maxTokens: req.maxTokens,
          signal: context.signal,
        }),
    );
    const candidates = parseMemoryCandidates(res.content, existingActive);
    const llmAlreadyScreened = isGuardedInference(inference);
    for (const [idx, cand] of candidates.entries()) {
      await writeCandidate(
        `llm-${idx}`,
        {
          content: cand.content,
          category: cand.category,
          kind: cand.kind ?? (cand.category === 'preference' ? 'preference' : 'fact'),
          slotKey: cand.slotKey,
          supersedesId: cand.replacesId,
        },
        llmAlreadyScreened,
      );
    }
    const trace: MemoryExtractTrace = {
      schemaVersion: 1,
      traceId: `${context.lease.job.id}:memory`,
      kind: 'memory.extract',
      conversationId,
      userMessageId,
      assistantMessageId,
      status: 'completed',
      model: res.model ?? inference.model,
      usage: res.usage,
      durationMs: Math.max(0, Date.now() - startedMs),
      extractedCount: candidates.length + markersResult.markers.length,
      savedCount,
      createdAt: nowIso,
    };
    await writeTraceBestEffort(workspace, owner, trace, context);
  }
}

export type RecalledTraceMemory = NonNullable<AssistantTurnTrace['recalledMemories']>[number];

export interface RecallTurnMemoriesInput {
  workspace: BackgroundWorkspace;
  semanticIndex?: MemorySemanticIndex;
  owner: string;
  query: string;
  memoryRows: readonly BackgroundDataRecord[];
  purgeRows: readonly BackgroundDataRecord[];
  signal?: AbortSignal;
}

function toTraceMemory(
  memory: MemoryRecord,
  matchReason: 'lexical' | 'semantic' | 'entity' | 'core',
): RecalledTraceMemory {
  const ev = memory.evidence?.[0];
  const source: NonNullable<RecalledTraceMemory['source']> = {
    ...(memory.sourceConversationId || ev?.conversationId
      ? { conversationId: memory.sourceConversationId ?? ev?.conversationId }
      : {}),
    ...(memory.sourceMessageId || ev?.messageId ? { sourceMessageId: memory.sourceMessageId ?? ev?.messageId } : {}),
    ...(memory.provenance?.displayName ? { displayName: memory.provenance.displayName } : {}),
    ...(memory.provenance?.verifiedOrigin ? { verifiedOrigin: memory.provenance.verifiedOrigin } : {}),
    ...(ev?.protocol ? { protocol: ev.protocol } : {}),
    ...(ev?.recordId ? { recordId: ev.recordId } : {}),
  };
  return {
    id: memory.id,
    content: memory.content,
    kind: memory.kind,
    originClass: memory.originClass,
    status: memory.status,
    matchReason,
    ...(memory.updatedAt ? { updatedAt: memory.updatedAt } : {}),
    ...(memory.entities?.length ? { entities: memory.entities.slice(0, 8) } : {}),
    ...(Object.keys(source).length ? { source } : {}),
  };
}

/** Filters active owner memories and runs hybrid lexical/semantic/entity + core recall for a chat turn. */
export async function recallTurnMemories(params: RecallTurnMemoriesInput): Promise<{
  recalledMemories: RecalledTraceMemory[];
  recalled: MemoryContext[];
}> {
  const { workspace, semanticIndex, owner, query, memoryRows, purgeRows, signal } = params;
  const allMemories = memoryRows.map(record =>
    normalizeMemoryRecord({ ...record.data, id: record.id } as unknown as MemoryRecord),
  );
  const suppressed = suppressedDigestsFromPurgeRows(purgeRows);
  const memories = await filterActiveOwnerMemories(allMemories, {
    suppressedDigests: suppressed,
    isForgotten: id => Boolean(workspace.coordinator?.jobs?.isForgottenSource?.(owner, id)),
  });
  const nowIso = new Date().toISOString();
  const queryLower = query.toLowerCase();
  const entityMatchIds = new Set(
    memories
      .filter(
        m =>
          Array.isArray(m.entities) &&
          m.entities.some(ent => {
            const token = ent.split(':').slice(1).join(':').trim().toLowerCase();
            return token.length >= 2 && queryLower.includes(token);
          }),
      )
      .map(m => m.id),
  );
  const {
    detailed: detailedRecall,
    core: coreMemories,
    lexicalIds,
    semanticIds: semanticMatchedIds,
  } = await hybridRecallMemories({
    ownerDid: owner,
    query,
    memories,
    limit: 8,
    confirmedOnly: true,
    alreadyResolved: true,
    nowIso,
    semanticIndex,
    semanticLimit: 12,
    semanticTimeoutMs: 800,
    coreLimit: 4,
    signal,
  });
  const recalledMemories: RecalledTraceMemory[] = [
    ...detailedRecall.memories.map(memory => {
      const matchReason: 'lexical' | 'semantic' | 'entity' = entityMatchIds.has(memory.id)
        ? 'entity'
        : !lexicalIds.has(memory.id) && semanticMatchedIds.has(memory.id)
          ? 'semantic'
          : 'lexical';
      return toTraceMemory(memory, matchReason);
    }),
    ...coreMemories.map(memory => toTraceMemory(memory, 'core')),
  ];
  const recalled: MemoryContext[] = [...recalledMemories];
  return { recalledMemories, recalled };
}
