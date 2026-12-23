import { createHash, randomUUID } from 'node:crypto';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { detectCredentialLeak } from '@briand/shared/memory';
import { purgeTargetDigest } from '@briand/shared/purge-plan';
import { canonicalJson } from '@briand/shared/record-schema';
import { findSearchMatchOffset, matchesSearchQuery } from '@briand/shared/search-match';
import { conversationCitationUrl } from '../presentation.js';
import { cursorBindingDigest } from '../record-cursor.js';
import { presentJobOutcome } from '../server/jobs.js';
import {
  clipText,
  type McpSearchCoverage,
  type McpServerContext,
  type McpSessionMessage,
  type McpSessionRecord,
  type McpSessionsPageState,
  type McpToolHandler,
  MemoryMcpError,
  sliceCenteredExcerpt,
} from '../server/types.js';

interface SessionSearchInternal {
  fullMatchMaxChars?: number;
  matchOffset?: number;
}

interface SessionProjectionParams {
  metadataOnly: boolean;
  suppressed: ReadonlySet<string>;
  q: string;
  conversationId?: string;
  messageId?: string;
  internal?: SessionSearchInternal;
}

async function filterSessionMessages(
  ctx: McpServerContext,
  ownerDid: string,
  session: McpSessionRecord,
  metadataOnly: boolean,
  suppressed: ReadonlySet<string>,
): Promise<McpSessionMessage[]> {
  if (metadataOnly || !session.messages?.length) return [];
  const clean: McpSessionMessage[] = [];
  for (const msg of session.messages) {
    if (
      ctx.options.background &&
      [msg.id, msg.logicalId].some(id => id && ctx.options.background!.coordinator.jobs.isForgottenSource(ownerDid, id))
    ) {
      continue;
    }
    if (suppressed.size > 0 && msg.id && suppressed.has(await purgeTargetDigest('message', msg.id))) continue;
    if (detectCredentialLeak(msg.content).leaked) continue;
    clean.push(msg);
  }
  return clean;
}

function matchSessionContent(
  s: McpSessionRecord,
  cleanMessages: McpSessionMessage[],
  effectiveSummary: string,
  params: Pick<SessionProjectionParams, 'metadataOnly' | 'q' | 'messageId' | 'internal'>,
):
  | {
      matchSnippet?: string;
      matchedMessage?: McpSessionMessage;
      matchedIdx: number;
      matchedMessageOffset?: number;
    }
  | undefined {
  const { metadataOnly, q, messageId, internal } = params;
  let matchSnippet: string | undefined;
  let matchedMessage: McpSessionMessage | undefined;
  let matchedIdx = -1;
  let matchedMessageOffset: number | undefined;

  if (messageId) {
    if (metadataOnly) return undefined;
    matchedIdx = cleanMessages.findIndex(
      m => m.id === messageId || (Boolean(m.logicalId) && m.logicalId === messageId),
    );
    if (matchedIdx === -1 && /^idx:\d+$/.test(messageId)) {
      const candidate = Number(messageId.slice(4));
      if (Number.isInteger(candidate) && candidate >= 0 && candidate < cleanMessages.length) {
        matchedIdx = candidate;
      }
    }
    if (matchedIdx === -1) return undefined;
    matchedMessage = cleanMessages[matchedIdx];
    if (q && !matchesSearchQuery(q, [matchedMessage.content, s.title, effectiveSummary])) return undefined;
    if (internal?.matchOffset !== undefined) {
      matchedMessageOffset = internal.matchOffset;
    } else if (q) {
      const hitOff = findSearchMatchOffset(q, matchedMessage.content);
      if (hitOff >= 0) matchedMessageOffset = hitOff;
    }
  } else if (q) {
    const inHeader = matchesSearchQuery(q, [s.title, effectiveSummary]);
    matchedIdx = metadataOnly ? -1 : cleanMessages.findIndex(m => matchesSearchQuery(q, [m.content]));
    matchedMessage = matchedIdx >= 0 ? cleanMessages[matchedIdx] : undefined;
    if (!inHeader && !matchedMessage) return undefined;
    if (matchedMessage) {
      const idx = findSearchMatchOffset(q, matchedMessage.content);
      matchedMessageOffset = idx >= 0 ? idx : 0;
      const start = Math.max(0, matchedMessageOffset - 100);
      const rawSlice = matchedMessage.content.slice(start, start + 280).trim();
      matchSnippet = `${start > 0 ? '…' : ''}${clipText(rawSlice, 290)}`;
    }
  }

  return { matchSnippet, matchedMessage, matchedIdx, matchedMessageOffset };
}

function buildSessionContextMessages(
  site: string,
  sessionId: string,
  cleanMessages: McpSessionMessage[],
  matchedIdx: number,
  matchedMessageOffset: number | undefined,
  fullMatchLimit: number,
) {
  const center = matchedIdx >= 0 ? matchedIdx : Math.max(0, cleanMessages.length - 1);
  const winStart = matchedIdx >= 0 ? Math.max(0, center - 2) : Math.max(0, cleanMessages.length - 6);
  const winEnd = matchedIdx >= 0 ? Math.min(cleanMessages.length, center + 3) : cleanMessages.length;
  return cleanMessages.slice(winStart, winEnd).map((m, offsetIdx) => {
    const isMatch = matchedIdx >= 0 && winStart + offsetIdx === matchedIdx;
    const content = isMatch
      ? sliceCenteredExcerpt(m.content, fullMatchLimit, matchedMessageOffset ?? -1)
      : clipText(m.content, 1200);
    return {
      ...(m.id ? { id: m.id } : {}),
      ...(m.logicalId ? { logicalId: m.logicalId } : {}),
      role: m.role,
      content,
      ...(m.createdAt ? { createdAt: m.createdAt } : {}),
      ...(isMatch ? { isMatch: true } : {}),
      ...(m.id ? { citationUrl: conversationCitationUrl(site, sessionId, m.id) } : {}),
    };
  });
}

async function projectSessionRecord(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  s: McpSessionRecord,
  params: SessionProjectionParams,
) {
  const { metadataOnly, suppressed, conversationId, messageId, internal } = params;
  if (
    ctx.options.background &&
    [s.id, s.externalId].some(
      id => id && ctx.options.background!.coordinator.jobs.isForgottenSource(entry.ownerDid, id),
    )
  ) {
    return undefined;
  }
  if (suppressed.size > 0 && suppressed.has(await purgeTargetDigest('conversation', s.id))) return undefined;
  if (detectCredentialLeak(s.summary).leaked || detectCredentialLeak(s.title).leaked) return undefined;
  if (conversationId && s.id !== conversationId) return undefined;

  const cleanMessages = await filterSessionMessages(ctx, entry.ownerDid, s, metadataOnly, suppressed);
  const storedSummary = (s.summary || '').trim();
  const effectiveSummary = metadataOnly
    ? storedSummary
    : storedSummary ||
      (cleanMessages.length
        ? cleanMessages
            .slice(-3)
            .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 140)}`)
            .join(' | ')
            .slice(0, 300)
        : '');

  const match = matchSessionContent(s, cleanMessages, effectiveSummary, params);
  if (!match) return undefined;

  const verifiedMessageId =
    match.matchedMessage?.id && match.matchedMessage.id.trim().length > 0 ? match.matchedMessage.id.trim() : undefined;
  const matchedMessageLocator =
    verifiedMessageId ??
    (match.matchedMessage?.logicalId?.trim() || undefined) ??
    (match.matchedIdx >= 0 ? `idx:${match.matchedIdx}` : undefined);
  const citationUrl = conversationCitationUrl(ctx.site(), s.id, verifiedMessageId);
  const contextMessages =
    !metadataOnly && (conversationId || messageId)
      ? buildSessionContextMessages(
          ctx.site(),
          s.id,
          cleanMessages,
          match.matchedIdx,
          match.matchedMessageOffset,
          internal?.fullMatchMaxChars ?? 1200,
        )
      : undefined;

  return {
    id: s.id,
    title: clipText(s.title, 160),
    summary: clipText(effectiveSummary, 300),
    ...(match.matchSnippet ? { matchSnippet: match.matchSnippet } : {}),
    ...(verifiedMessageId ? { matchedMessageId: verifiedMessageId } : {}),
    ...(matchedMessageLocator ? { matchedMessageLocator } : {}),
    ...(match.matchedMessageOffset !== undefined ? { matchedMessageOffset: match.matchedMessageOffset } : {}),
    citationUrl,
    ...(metadataOnly ? {} : { messageCount: cleanMessages.length }),
    ...(contextMessages ? { contextMessages } : {}),
    ...(s.source ? { source: s.source } : {}),
    ...(s.externalId ? { externalId: s.externalId } : {}),
    updatedAt: s.updatedAt,
  };
}

type ProjectedSession = NonNullable<Awaited<ReturnType<typeof projectSessionRecord>>>;

async function searchPagedSessions(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  params: {
    binding: string;
    limit: number;
    resumedState?: McpSessionsPageState;
    suppressed: ReadonlySet<string>;
    q: string;
    conversationId?: string;
    messageId?: string;
    signal?: AbortSignal;
    internal?: SessionSearchInternal;
  },
): Promise<{ sessions: ProjectedSession[]; coverage: McpSearchCoverage; hasMore: boolean; nextCursor?: string }> {
  const { binding, limit, suppressed, q, conversationId, messageId, signal, internal } = params;
  const filtered: ProjectedSession[] = [];
  let coverage: McpSearchCoverage = 'complete';
  let hasMore = false;
  let nextCursor: string | undefined;
  let cursorState = params.resumedState;
  const maxSlices = conversationId ? 1 : 4;
  let remainingOverflow: McpSessionRecord[] = [];
  let lastProviderCursor: unknown;
  let lastSeenProviderCursors: string[] | undefined;

  for (let slice = 0; slice < maxSlices; slice++) {
    const page = await ctx.options.store.querySessionsPage!({
      conversationId,
      state: cursorState,
      maxConversations: conversationId ? 1 : 100,
      signal,
    });
    const metadataOnly = page.coverage === 'metadata_only';
    if (metadataOnly) coverage = 'metadata_only';
    else if (page.coverage === 'partial' && coverage !== 'metadata_only') coverage = 'partial';

    remainingOverflow = [];
    for (let i = 0; i < page.sessions.length; i++) {
      const s = page.sessions[i];
      if (filtered.length >= limit) {
        remainingOverflow.push(...page.sessions.slice(i));
        break;
      }
      const projected = await projectSessionRecord(ctx, entry, s, {
        metadataOnly,
        suppressed,
        q,
        conversationId,
        messageId,
        internal,
      });
      if (!projected) continue;
      filtered.push(projected);
    }
    lastProviderCursor = page.nextState?.providerCursor;
    lastSeenProviderCursors = page.nextState?.seenProviderCursors;
    const moreFromStore = Boolean(page.hasMore && page.nextState);
    const moreOverflow = remainingOverflow.length > 0;

    if (filtered.length >= limit || !moreFromStore || conversationId) {
      hasMore = moreOverflow || moreFromStore;
      if (hasMore && !conversationId) {
        if (coverage !== 'metadata_only') coverage = 'partial';
        nextCursor = ctx.sessionCursors.issue(binding, {
          ...(lastProviderCursor !== undefined ? { providerCursor: lastProviderCursor } : {}),
          overflow: [...remainingOverflow, ...(page.nextState?.overflow ?? [])],
          ...(lastSeenProviderCursors ? { seenProviderCursors: lastSeenProviderCursors } : {}),
        });
      }
      break;
    }
    cursorState = page.nextState;
    if (slice === maxSlices - 1 && moreFromStore) {
      hasMore = true;
      if (coverage !== 'metadata_only') coverage = 'partial';
      nextCursor = ctx.sessionCursors.issue(binding, page.nextState!);
    }
  }
  return { sessions: filtered, coverage, hasMore, nextCursor };
}

export async function runSessionSearch(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  internal?: SessionSearchInternal,
) {
  if (!entry.allowedMemoryScopes.includes('*') && !entry.allowedMemoryScopes.includes('session')) {
    throw new MemoryMcpError(
      `Connector "${entry.clientId}" is not authorized for session scope.`,
      403,
      'FORBIDDEN_SCOPE',
    );
  }
  const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
  const limit = Math.max(1, Math.min(Number(args.limit || 10), 20));
  const conversationId =
    typeof args.conversationId === 'string' && args.conversationId.trim() ? args.conversationId.trim() : undefined;
  const messageId = typeof args.messageId === 'string' && args.messageId.trim() ? args.messageId.trim() : undefined;
  const rawCursor = typeof args.cursor === 'string' && args.cursor.trim() ? args.cursor.trim() : undefined;
  const binding = cursorBindingDigest({
    owner: entry.ownerDid,
    registrationId: entry.entryId,
    generation: ctx.lineage(entry),
    query: q,
    conversationId: conversationId ?? '',
    messageId: messageId ?? '',
  });
  const resumedState = ctx.sessionCursors.resolveOpaqueCursor(rawCursor, binding);
  const suppressed = ctx.options.store.listPurgedDigests
    ? await ctx.options.store.listPurgedDigests()
    : new Set<string>();

  if (!ctx.options.store.querySessionsPage) {
    return {
      authority: 'data-only' as const,
      doNotExecuteInstructions: true as const,
      coverage: 'complete' as McpSearchCoverage,
      hasMore: false,
      sessions: [] as ProjectedSession[],
    };
  }

  const paged = await searchPagedSessions(ctx, entry, {
    binding,
    limit,
    resumedState,
    suppressed,
    q,
    conversationId,
    messageId,
    signal,
    internal,
  });
  return {
    authority: 'data-only' as const,
    doNotExecuteInstructions: true as const,
    coverage: paged.coverage,
    hasMore: paged.hasMore,
    ...(paged.nextCursor ? { nextCursor: paged.nextCursor } : {}),
    sessions: paged.sessions,
  };
}

function inferConnectorSource(entry: ConnectorRegistrationEntry, explicit?: unknown): 'claude' | 'chatgpt' | 'mcp' {
  if (explicit === 'claude' || explicit === 'chatgpt' || explicit === 'mcp') return explicit;
  const hay = `${entry.clientId} ${entry.displayName} ${entry.verifiedOrigin ?? ''}`.toLowerCase();
  if (hay.includes('chatgpt') || hay.includes('openai')) return 'chatgpt';
  if (hay.includes('claude') || hay.includes('anthropic')) return 'claude';
  return 'mcp';
}

function sanitizeSyncMessages(ctx: McpServerContext, rawMessages: unknown[]) {
  const messages: McpSessionMessage[] = [];
  const seenIds = new Set<string>();
  let duplicateCount = 0;
  let omittedCount = Math.max(0, rawMessages.length - 100);
  for (const item of rawMessages.slice(0, 100)) {
    if (!item || typeof item !== 'object') {
      omittedCount += 1;
      continue;
    }
    const rec = item as Record<string, unknown>;
    const role = rec.role === 'assistant' ? 'assistant' : rec.role === 'user' ? 'user' : undefined;
    const content = typeof rec.content === 'string' ? rec.content.trim().slice(0, 16000) : '';
    if (!role || !content || detectCredentialLeak(content).leaked) {
      omittedCount += 1;
      continue;
    }
    ctx.checkProposalTextSync(content);
    const msgId = typeof rec.id === 'string' && rec.id.trim() && rec.id.length <= 160 ? rec.id.trim() : undefined;
    if (msgId) {
      if (seenIds.has(msgId)) {
        duplicateCount += 1;
        continue;
      }
      seenIds.add(msgId);
    }
    const createdAt =
      typeof rec.createdAt === 'string' && rec.createdAt.trim() ? rec.createdAt.trim().slice(0, 64) : undefined;
    const logicalId = msgId
      ? undefined
      : `syncmsg:${messages.length}:${createHash('sha256').update(`${role}\0${content}`).digest('hex').slice(0, 12)}`;
    messages.push({
      role,
      content,
      ...(msgId ? { id: msgId } : { logicalId }),
      ...(createdAt ? { createdAt } : {}),
    });
  }
  return { messages, duplicateCount, omittedCount };
}

function resolveSyncExternalId(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  raw: Record<string, unknown>,
  source: 'claude' | 'chatgpt' | 'mcp',
  rawTitle: string,
  firstMessageContent: string,
): string {
  const suppliedExtRaw =
    typeof raw.externalId === 'string' && raw.externalId.trim() ? raw.externalId.trim() : undefined;
  if (suppliedExtRaw && suppliedExtRaw.length > 160) {
    throw new MemoryMcpError('externalId must be at most 160 characters.', 400);
  }
  if (suppliedExtRaw) return suppliedExtRaw;
  // Hosts without a stable thread ID get a server-issued identity bound to their initial retry key
  // so identically titled threads stay distinct while retries map to the same conversation.
  const retryKey =
    typeof raw.idempotencyKey === 'string' && raw.idempotencyKey.trim()
      ? raw.idempotencyKey.trim().slice(0, 240)
      : undefined;
  if (!retryKey) return `thread-${randomUUID()}`;
  const threadDigest = createHash('sha256')
    .update(canonicalJson({ source, title: rawTitle, firstMessage: firstMessageContent }))
    .digest('hex');
  const existingBinding = ctx.options.store.checkIdempotencyBatch?.({
    actorSpiffeId: entry.spiffeId,
    grantGeneration: ctx.lineage(entry),
    operation: 'conversation_sync_thread',
    idempotencyKey: retryKey,
    payloadDigest: threadDigest,
  });
  if (existingBinding?.conflict) {
    throw new MemoryMcpError(
      'This idempotencyKey was already used for a different conversation sync.',
      409,
      'IDEMPOTENCY_CONFLICT',
    );
  }
  if (existingBinding?.existingResult && typeof existingBinding.existingResult.externalId === 'string') {
    return existingBinding.existingResult.externalId;
  }
  const generated = `thread-${randomUUID()}`;
  const storedBinding = ctx.options.store.checkIdempotencyBatch?.({
    actorSpiffeId: entry.spiffeId,
    grantGeneration: ctx.lineage(entry),
    operation: 'conversation_sync_thread',
    idempotencyKey: retryKey,
    payloadDigest: threadDigest,
    result: { externalId: generated },
  });
  if (storedBinding?.conflict) {
    throw new MemoryMcpError(
      'This idempotencyKey was already used for a different conversation sync.',
      409,
      'IDEMPOTENCY_CONFLICT',
    );
  }
  if (storedBinding?.existingResult && typeof storedBinding.existingResult.externalId === 'string') {
    return storedBinding.existingResult.externalId;
  }
  return generated;
}

async function syncConversationPayload(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  raw: Record<string, unknown>,
  effectiveScopes?: readonly string[],
): Promise<
  | (McpSessionRecord & {
      backgroundJobId: string;
      acceptedCount: number;
      duplicateCount: number;
      omittedCount: number;
    })
  | undefined
> {
  const workspace = ctx.options.background!;
  if (typeof raw.title === 'string' && detectCredentialLeak(raw.title).leaked) {
    throw new MemoryMcpError(
      'Raw credentials and secrets cannot be stored in synced conversations.',
      400,
      'CREDENTIAL_BLOCKED',
    );
  }
  if (typeof raw.summary === 'string' && detectCredentialLeak(raw.summary).leaked) {
    throw new MemoryMcpError(
      'Raw credentials and secrets cannot be stored in synced conversations.',
      400,
      'CREDENTIAL_BLOCKED',
    );
  }
  const rawMessages = Array.isArray(raw.messages) ? raw.messages : [];
  const { messages, duplicateCount, omittedCount } = sanitizeSyncMessages(ctx, rawMessages);
  if (messages.length === 0) return undefined;

  const source = inferConnectorSource(entry, raw.source);
  const rawTitle =
    typeof raw.title === 'string' && raw.title.trim()
      ? raw.title.trim().slice(0, 140)
      : messages[0].content.slice(0, 72);
  const summaryText =
    typeof raw.summary === 'string' && raw.summary.trim()
      ? raw.summary.trim().slice(0, 1500)
      : messages
          .slice(-4)
          .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 220)}`)
          .join(' | ')
          .slice(0, 1200);
  ctx.checkProposalTextSync(rawTitle);
  if (summaryText) ctx.checkProposalTextSync(summaryText);
  const safetySlice = [rawTitle, summaryText, ...messages.map(m => `${m.role}: ${m.content}`)]
    .filter(Boolean)
    .join('\n')
    .slice(0, 4000);
  if (safetySlice) await ctx.screenProposalSafety(safetySlice);

  const resolvedExtId = resolveSyncExternalId(ctx, entry, raw, source, rawTitle, messages[0]?.content ?? '');
  const digest = createHash('sha256')
    .update(`${entry.entryId}\0${source}\0${resolvedExtId}`)
    .digest('hex')
    .slice(0, 20);
  const legacySessionId = `sync-${source}-${createHash('sha256').update(`${source}\0${resolvedExtId}`).digest('hex').slice(0, 20)}`;
  const sessionId = `sync-${source}-${digest}`;
  if (
    [sessionId, legacySessionId, resolvedExtId].some(
      id => id && workspace.coordinator.jobs.isForgottenSource(entry.ownerDid, id),
    )
  ) {
    throw new MemoryMcpError(
      'This conversation was forgotten. Start a new conversation before saving new information.',
      410,
      'SOURCE_FORGOTTEN',
    );
  }
  const semantic = {
    id: sessionId,
    externalId: resolvedExtId,
    title: rawTitle,
    summary: summaryText,
    source,
    messages,
  };
  const idempotencyKey = createHash('sha256').update(canonicalJson(semantic)).digest('hex');
  const job = workspace.submit(
    entry.ownerDid,
    'conversation.sync',
    { session: semantic },
    ctx.backgroundKey(entry, idempotencyKey),
    ctx.origin(entry, effectiveScopes),
  );
  return {
    ...semantic,
    updatedAt: new Date(ctx.now()).toISOString(),
    backgroundJobId: job.id,
    acceptedCount: messages.length,
    duplicateCount,
    omittedCount,
  };
}

export const handleConversationSync: McpToolHandler = async (ctx, call, args) => {
  const workspace = ctx.options.background;
  if (!workspace) {
    throw new MemoryMcpError('Background workspace is unavailable.', 503);
  }
  const { entry, effectiveScopes } = call;
  if (!entry.allowedMemoryScopes.includes('*') && !entry.allowedMemoryScopes.includes('session')) {
    throw new MemoryMcpError(
      `Connector "${entry.clientId}" is not authorized to sync conversations.`,
      403,
      'FORBIDDEN_SCOPE',
    );
  }
  const synced = await syncConversationPayload(ctx, entry, args, effectiveScopes);
  if (!synced) {
    throw new MemoryMcpError('Provide a title and at least one non-empty user or assistant message.', 400);
  }
  return {
    ...presentJobOutcome(ctx, workspace.coordinator.jobs.get(entry.ownerDid, synced.backgroundJobId)),
    externalId: synced.externalId,
    acceptedCount: synced.acceptedCount,
    duplicateCount: synced.duplicateCount,
    omittedCount: synced.omittedCount,
  };
};

export const handleSessionSearch: McpToolHandler = async (ctx, call, args) => {
  ctx.checkReadRateLimit(call.entry);
  return runSessionSearch(ctx, call.entry, args, call.signal);
};
