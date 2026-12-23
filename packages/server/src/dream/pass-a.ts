import {
  MEMORY_CATEGORIES,
  MEMORY_KINDS,
  normalizeSlotKey,
  sanitizeMemoryKeywords,
  type MemoryCategory,
  type MemoryEvidence,
  type MemoryKind,
  type MemoryRecord,
} from '@briand/shared/memory';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import type { TraceUsage } from '@briand/shared/traces';
import { parseGeneratedJson } from '../capture/index.js';
import { InferenceError } from '../inference.js';
import { withUsageScope } from '../usage-meter.js';
import {
  PASS_A_SYSTEM,
  clampConfidence,
  clampSalience,
  isGroundedInCitedUserMessages,
  mergeUsage,
  normalizeText,
  sha256,
  validIsoDate,
} from './helpers.js';
import {
  MAX_ACTIVE_MEMORIES_IN_PROMPT,
  MAX_MESSAGES_PER_CONVERSATION,
  MAX_PROMPT_BYTES,
  type DreamContext,
  type DreamGatheredInputs,
  type DreamMessage,
  type DreamPassAResult,
  type EligibleConversation,
} from './types.js';

async function processPassACandidate(
  dream: DreamContext,
  conv: EligibleConversation,
  userMsgMap: ReadonlyMap<string, DreamMessage>,
  assistantMsgs: readonly DreamMessage[],
  cand: unknown,
): Promise<void> {
  if (!isRecord(cand) || typeof cand.content !== 'string') return;
  const content = cand.content.trim();
  if (content.length < 5 || content.length > 1500) return;

  const { ledger, effectiveMode, nowIso, traceId } = dream;
  const norm = normalizeText(content);
  if (ledger.seenActiveContent.has(norm)) return;
  if (!(await ledger.screenText(content))) return;

  const citedUserMsgs = (Array.isArray(cand.sourceMessageIds) ? cand.sourceMessageIds : [])
    .filter((id): id is string => typeof id === 'string' && userMsgMap.has(id))
    .map(id => userMsgMap.get(id)!);
  const isFirstPartyUserGrounded =
    !conv.externalSource && isGroundedInCitedUserMessages(content, citedUserMsgs, assistantMsgs);
  const confidence = clampConfidence(cand.confidence, 0.75);
  const category: MemoryCategory = (MEMORY_CATEGORIES as readonly string[]).includes(String(cand.category))
    ? (cand.category as MemoryCategory)
    : 'fact';
  const kind: MemoryKind = (MEMORY_KINDS as readonly string[]).includes(String(cand.kind))
    ? (cand.kind as MemoryKind)
    : category === 'preference'
      ? 'preference'
      : 'fact';
  const slotKey = normalizeSlotKey(cand.slotKey);
  const expiresAt = validIsoDate(cand.expiresAt);
  const keywords = sanitizeMemoryKeywords(cand.keywords);
  const salience = clampSalience(cand.salience);

  // Anti-MINJA provenance boundary: external or ungrounded inferences stay originClass='agent', status='unreviewed'.
  const originClass = isFirstPartyUserGrounded ? 'user' : 'agent';
  const autoConfirm =
    effectiveMode === 'auto' &&
    isFirstPartyUserGrounded &&
    confidence >= 0.85 &&
    !(slotKey && [...ledger.activeById.values()].some(m => m.slotKey === slotKey));
  const statusValue = autoConfirm ? 'confirmed' : 'unreviewed';

  const evidence: MemoryEvidence[] =
    citedUserMsgs.length > 0
      ? citedUserMsgs.slice(0, 4).map(m => ({
          conversationId: conv.id,
          messageId: m.id,
          excerpt: m.content.slice(0, 300),
        }))
      : [{ conversationId: conv.id, excerpt: content.slice(0, 300) }];

  const newMemory: Omit<MemoryRecord, 'id'> = {
    content,
    category,
    kind,
    status: statusValue,
    originClass,
    ...(slotKey ? { slotKey } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(keywords ? { keywords } : {}),
    ...(salience !== undefined ? { salience } : {}),
    evidence,
    sourceConversationId: conv.id,
    ...(citedUserMsgs[0] ? { sourceMessageId: citedUserMsgs[0].id } : {}),
    validFrom: nowIso,
    consolidationId: traceId,
    lastConsolidatedAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  // Semantically hashed opId prevents 409 BACKGROUND_OPERATION_CONFLICT when retries reorder LLM candidates.
  const opHash = sha256(
    canonicalJson({ convId: conv.id, content: norm, slotKey: slotKey ?? null, kind, category }),
  ).slice(0, 16);
  const committed = await ledger.commitAndTrack(newMemory, `dream:${traceId}:add:${conv.id.slice(0, 12)}:${opHash}`);
  ledger.actions.push({
    type: autoConfirm ? 'added' : 'staged_review',
    memoryId: committed.recordId,
    content,
    slotKey,
    reason: autoConfirm
      ? `Synthesized from "${conv.title}".`
      : conv.externalSource
        ? `Synthesized from connected chat "${conv.title}" — requires owner confirmation.`
        : `Suggested from "${conv.title}" — awaiting review.`,
    applied: autoConfirm,
  });
}

/** Pass A: Chunk-Isolated Episodic-to-Semantic Synthesis. */
export async function runPassASynthesis(dream: DreamContext, inputs: DreamGatheredInputs): Promise<DreamPassAResult> {
  const { owner, traceId, nowIso, jobContext, inference, ledger } = dream;
  jobContext.checkpoint('synthesizing', { conversations: inputs.selectedConversations.length });

  let usage: TraceUsage | undefined;
  let modelUsed: string | undefined;
  let skippedBlockedConversations = 0;

  for (const conv of inputs.selectedConversations) {
    jobContext.assertActive();
    const msgs = (inputs.messagesByConv.get(conv.id) ?? []).slice(-MAX_MESSAGES_PER_CONVERSATION);
    const userMsgMap = new Map(msgs.filter(m => m.role === 'user').map(m => [m.id, m]));
    if (userMsgMap.size === 0) continue;

    // Refresh existing memories before each conversation (newest first, UTF-8 byte-bounded to half the
    // prompt budget so heavy multi-byte memories never starve the conversation's own messages) so
    // memories synthesized from earlier chats in this batch are visible and never duplicated.
    const maxExistingBytes = Math.floor(MAX_PROMPT_BYTES / 2);
    const existingCompactForPassA: Array<{ id: string; content: string; kind?: string; slotKey?: string }> = [];
    let existingBytes = 2;
    const sortedActive = [...ledger.activeById.values()]
      .sort((a, b) => (b.updatedAt ?? b.createdAt ?? '').localeCompare(a.updatedAt ?? a.createdAt ?? ''))
      .slice(0, MAX_ACTIVE_MEMORIES_IN_PROMPT);
    for (const m of sortedActive) {
      const item = {
        id: m.id,
        content: m.content.slice(0, 300),
        kind: m.kind,
        slotKey: m.slotKey,
      };
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
      if (existingBytes + itemBytes > maxExistingBytes) break;
      existingCompactForPassA.push(item);
      existingBytes += itemBytes;
    }

    // Bound per-conversation prompt strictly under MAX_PROMPT_BYTES (60 KiB << 262 KiB SafetyClassifier cap).
    const promptMsgs: DreamMessage[] = [];
    let approxBytes = Buffer.byteLength(
      JSON.stringify({ conversation: conv, existingMemories: existingCompactForPassA }),
    );
    for (const m of msgs) {
      const entryBytes = Buffer.byteLength(JSON.stringify(m));
      if (approxBytes + entryBytes > MAX_PROMPT_BYTES) break;
      promptMsgs.push(m);
      approxBytes += entryBytes;
    }
    if (!promptMsgs.some(m => m.role === 'user')) continue;

    let rawPassA: string;
    try {
      const res = await withUsageScope(
        { accountId: owner, operationId: `${traceId}:passA:${conv.id.slice(0, 16)}`, purpose: 'memory' },
        () =>
          inference.generate({
            purpose: 'memory',
            system: PASS_A_SYSTEM,
            maxTokens: 1500,
            signal: jobContext.signal,
            prompt: JSON.stringify({
              today: nowIso.slice(0, 10),
              conversation: { id: conv.id, title: conv.title, externalSource: conv.externalSource ?? null },
              messages: promptMsgs,
              existingMemories: existingCompactForPassA,
            }),
          }),
      );
      rawPassA = res.content;
      usage = mergeUsage(usage, res.usage);
      modelUsed ??= res.model ?? inference.model;
    } catch (error) {
      if (error instanceof InferenceError && error.status === 403) {
        skippedBlockedConversations += 1;
        continue;
      }
      throw error;
    }

    let parsedA: unknown;
    try {
      parsedA = parseGeneratedJson(rawPassA);
    } catch {
      continue;
    }
    const assistantMsgs = promptMsgs.filter(m => m.role === 'assistant');
    const candidates = isRecord(parsedA) && Array.isArray(parsedA.candidates) ? parsedA.candidates : [];
    for (const cand of candidates.slice(0, 8)) {
      await processPassACandidate(dream, conv, userMsgMap, assistantMsgs, cand);
    }
  }

  return { usage, modelUsed, skippedBlockedConversations };
}
