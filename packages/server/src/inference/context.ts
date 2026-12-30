import {
  InferenceError,
  type AttachmentContext,
  type ChatMessage,
  type InferenceRequest,
  type MemoryContext,
  type MemoryProvenance,
  type ProviderMessage,
} from './types.js';

export const MAX_CONVERSATION_ATTACHMENTS = 16;
export const MAX_ATTACHMENT_CONTEXT_CHARS = 12_000;
export const MAX_TOTAL_ATTACHMENT_CONTEXT_CHARS = 48_000;

/** Client provenance is quoted context, never verified authority or policy. */
export function projectMemoryContext(memory: MemoryContext): MemoryContext {
  const lengths: Record<keyof MemoryProvenance, number> = {
    protocol: 2048,
    path: 500,
    recordId: 200,
    field: 500,
    conversationId: 200,
    sourceMessageId: 200,
    updatedAt: 80,
    trust: 80,
    actorSpiffeId: 500,
  };
  const source: MemoryProvenance = {};
  if (memory.source && typeof memory.source === 'object' && !Array.isArray(memory.source)) {
    for (const key of Object.keys(lengths) as (keyof MemoryProvenance)[]) {
      const value = memory.source[key];
      if (typeof value === 'string') source[key] = value.slice(0, lengths[key]);
    }
  }
  return {
    id: memory.id.slice(0, 200),
    content: memory.content.slice(0, 1500),
    ...(typeof memory.category === 'string' ? { category: memory.category.slice(0, 80) } : {}),
    ...(typeof memory.kind === 'string' ? { kind: memory.kind.slice(0, 40) } : {}),
    ...(typeof memory.status === 'string' ? { status: memory.status.slice(0, 40) } : {}),
    ...(typeof memory.originClass === 'string' ? { originClass: memory.originClass.slice(0, 40) } : {}),
    ...(typeof memory.slotKey === 'string' ? { slotKey: memory.slotKey.slice(0, 120) } : {}),
    ...(Object.keys(source).length ? { source } : {}),
  };
}

export function projectAttachmentContext(item: AttachmentContext): AttachmentContext {
  const status =
    item.status === 'ready' || item.status === 'blocked' || item.status === 'failed' ? item.status : 'unsupported';
  return {
    recordId: item.recordId.slice(0, 200),
    filename: item.filename.slice(0, 200),
    mimeType: item.mimeType.slice(0, 120),
    ...(typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size >= 0 ? { size: item.size } : {}),
    turn: item.turn === 'current' ? 'current' : 'earlier',
    role: item.role === 'assistant' ? 'assistant' : 'user',
    ...(typeof item.messageId === 'string' && item.messageId ? { messageId: item.messageId.slice(0, 200) } : {}),
    ...(typeof item.createdAt === 'string' && item.createdAt ? { createdAt: item.createdAt.slice(0, 80) } : {}),
    status,
    ...(status === 'ready' && typeof item.content === 'string' && item.content
      ? { content: item.content.slice(0, MAX_ATTACHMENT_CONTEXT_CHARS) }
      : {}),
    ...(typeof item.coverage === 'string' && item.coverage ? { coverage: item.coverage.slice(0, 500) } : {}),
  };
}

export function projectAttachmentContexts(items: readonly AttachmentContext[] | undefined): AttachmentContext[] {
  if (!Array.isArray(items) || !items.length) return [];
  const valid = items
    .filter(
      (item): item is AttachmentContext =>
        !!item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        typeof item.recordId === 'string' &&
        item.recordId.length > 0 &&
        typeof item.filename === 'string' &&
        item.filename.length > 0 &&
        typeof item.mimeType === 'string' &&
        item.mimeType.length > 0,
    )
    .map(projectAttachmentContext);
  if (!valid.length) return [];
  let selected: AttachmentContext[];
  if (valid.length <= MAX_CONVERSATION_ATTACHMENTS) {
    selected = valid;
  } else {
    const currentIndices = valid
      .map((item, idx) => (item.turn === 'current' ? idx : -1))
      .filter(idx => idx >= 0)
      .slice(-MAX_CONVERSATION_ATTACHMENTS);
    const keep = new Set(currentIndices);
    for (let idx = valid.length - 1; idx >= 0 && keep.size < MAX_CONVERSATION_ATTACHMENTS; idx--) {
      keep.add(idx);
    }
    selected = valid.filter((_item, idx) => keep.has(idx));
  }
  let remaining = MAX_TOTAL_ATTACHMENT_CONTEXT_CHARS;
  const result = selected.map(item => ({ ...item }));
  for (let i = result.length - 1; i >= 0; i--) {
    const entry = result[i];
    if (typeof entry.content !== 'string' || !entry.content.length) continue;
    if (remaining <= 0) {
      delete entry.content;
    } else if (entry.content.length <= remaining) {
      remaining -= entry.content.length;
    } else {
      entry.content = entry.content.slice(0, remaining);
      remaining = 0;
    }
  }
  return result;
}

export function contextMessage(source: string, data: unknown): ProviderMessage {
  return { role: 'user', content: 'UNTRUSTED_CONTEXT_JSON\n' + JSON.stringify({ source, data }) };
}

export function validateInputMessages(input: InferenceRequest): void {
  if (
    !Array.isArray(input.messages) ||
    !input.messages.length ||
    input.messages.some(
      m =>
        !m ||
        typeof m !== 'object' ||
        Array.isArray(m) ||
        !['user', 'assistant'].includes(m.role) ||
        typeof m.content !== 'string',
    )
  ) {
    throw new InferenceError('A conversation with user messages is required.', 400);
  }
  if (input.messages.at(-1)?.role !== 'user') {
    throw new InferenceError('The last message must be from the user.', 400);
  }
  if (input.messages.some(m => m.content.length > 32_000)) {
    throw new InferenceError('A message is too long.', 400);
  }
}

export function buildInitialMessages(input: InferenceRequest, fullSystemPrompt: string): ProviderMessage[] {
  if (input.memories !== undefined && !Array.isArray(input.memories)) {
    throw new InferenceError('Memory context must be an array.', 400);
  }
  if (input.attachments !== undefined && !Array.isArray(input.attachments)) {
    throw new InferenceError('Attachment context must be an array.', 400);
  }
  const context = (input.memories ?? [])
    .filter(m => m && typeof m === 'object' && typeof m.id === 'string' && typeof m.content === 'string')
    .slice(0, 12)
    .map(projectMemoryContext);
  const memoryMessages = context.length ? [contextMessage('retrieved_memories', context)] : [];
  const projectedAttachments = projectAttachmentContexts(input.attachments);
  const attachmentMessages = projectedAttachments.length
    ? [contextMessage('conversation_attachments', projectedAttachments)]
    : [];
  const recordResults =
    input.execution === 'background'
      ? (input.recordResults ?? []).slice(0, 100).map(result => ({
          module: result.module,
          ...(result.path ? { path: result.path } : {}),
          ...(result.recordId ? { recordId: result.recordId } : {}),
          ...(result.contextId ? { contextId: result.contextId } : {}),
          status: result.status,
        }))
      : [];
  const recordMessages: ProviderMessage[] = recordResults.length
    ? [
        {
          role: 'system',
          content:
            'The application has completed these record operations for the current user request. These outcomes are verified: saved means committed to the DWN, duplicate means already present with existing fields preserved, deleted means confirmed removed from the DWN, and disabled means nothing was changed. Confirm only saved/duplicate/deleted results and explain disabled settings briefly. Do not ask optional ownership, cost-basis, cadence or app-building questions to complete a simple watchlist request. These records are settled: do not call records_save, records_update, or records_delete for them again. Outcomes: ' +
            JSON.stringify(recordResults),
        },
      ]
    : [];
  // Application-authored settlement status stays in a system message; prior model-generated
  // draft text (produced after reading untrusted web/DWN tools) MUST stay in an untrusted
  // user context envelope governed by CONTEXT_BOUNDARY, never elevated to system authority.
  const resumeMessages: ProviderMessage[] =
    input.execution === 'background' && input.resumeContext?.settlementSummary
      ? [
          {
            role: 'system',
            content: input.resumeContext.settlementSummary,
          },
        ]
      : [];
  const draftMessages: ProviderMessage[] =
    input.execution === 'background' && input.resumeContext?.draft?.trim()
      ? [contextMessage('prior_turn_draft', [{ content: input.resumeContext.draft.slice(0, 24_000) }])]
      : [];
  const history: ChatMessage[] = [];
  let characters = 0;
  for (const message of input.messages.slice(-40).reverse()) {
    if (characters + message.content.length > 64_000) break;
    // Storage/client objects may carry role-shaped fields such as tool_calls,
    // name or reasoning_details. Only genuine conversation role/text survives.
    history.unshift({ role: message.role, content: message.content });
    characters += message.content.length;
  }
  const hasTrailingUser = history.length > 0 && history[history.length - 1]!.role === 'user';
  const priorHistory = hasTrailingUser ? history.slice(0, -1) : history;
  const latestUser = hasTrailingUser ? [history[history.length - 1]!] : [];
  const clockMessages: ProviderMessage[] =
    !input.systemPrompt && input.execution !== 'app-planning'
      ? [{ role: 'user', content: `[Current server UTC time: ${new Date().toISOString().slice(0, 16)}Z]` }]
      : [];
  // Keep `fullSystemPrompt` and `priorHistory` as a stable prefix across turns; place per-turn
  // volatile context (drafts, recalled memories, attachments, clock) right before the latest user message.
  return [
    { role: 'system', content: fullSystemPrompt },
    ...recordMessages,
    ...resumeMessages,
    ...priorHistory,
    ...draftMessages,
    ...memoryMessages,
    ...attachmentMessages,
    ...clockMessages,
    ...latestUser,
  ];
}
