import { createHash } from 'node:crypto';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { isRecord } from '@briand/shared/record-schema';
import { normalizeMemoryRecord } from '@briand/shared/memory';
import { purgeTargetDigest } from '@briand/shared/purge-plan';
import { JobExecutionError, type JobExecutionContext, type JobOutcome } from './background-job-runner.js';
import type { BackgroundWorkspace } from './background-workspace.js';
import { suppressedDigestsFromPurgeRows } from './memory.js';
import type { McpSessionRecord } from './mcp/server/index.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export class BackgroundSyncService {
  constructor(private readonly workspace: BackgroundWorkspace) {}
  async memory(raw: unknown, context: JobExecutionContext): Promise<JobOutcome> {
    if (
      !isRecord(raw) ||
      !isRecord(raw.memory) ||
      typeof raw.memory.content !== 'string' ||
      raw.memory.content.length < 5 ||
      raw.memory.content.length > 1500
    )
      throw new JobExecutionError('INVALID_MEMORY', 'Invalid memory proposal.', false);
    const owner = context.lease.ownerDid;
    if (
      context.lease.job.origin?.channel === 'mcp' &&
      !this.workspace.connectorHasScope(owner, context.lease.job.origin, 'memory:propose')
    ) {
      throw new JobExecutionError(
        'INSUFFICIENT_SCOPE',
        'This connection does not have permission to propose memories.',
        false,
      );
    }
    const createdAt = context.lease.job.createdAt;
    let sourceConversationId: string | undefined;
    if (Array.isArray(raw.memory.evidence)) {
      const convRefs = [
        ...new Set(
          raw.memory.evidence
            .filter(
              (ev): ev is { conversationId: string } =>
                isRecord(ev) &&
                typeof ev.conversationId === 'string' &&
                ev.conversationId.trim().length > 0 &&
                ev.conversationId.trim().length <= 160,
            )
            .map(ev => ev.conversationId.trim()),
        ),
      ];
      if (convRefs.length > 0) {
        for (const convRef of convRefs) {
          if (this.workspace.coordinator.jobs.isForgottenSource(owner, convRef)) {
            return { result: { status: 'source-forgotten' } };
          }
        }
        const [conversations, purges] = await Promise.all([
          this.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'conversation', context),
          this.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'purge', context),
        ]);
        const suppressed = suppressedDigestsFromPurgeRows(purges);
        const actor = context.lease.job.origin?.actorId;
        for (const convRef of convRefs) {
          if (suppressed.has(await purgeTargetDigest('conversation', convRef))) {
            return { result: { status: 'source-forgotten' } };
          }
          const matched = conversations.find(
            c =>
              c.id === convRef ||
              (c.data.externalId === convRef &&
                (!c.data.externalActorId || !actor || c.data.externalActorId === actor)),
          );
          if (matched) {
            if (
              this.workspace.coordinator.jobs.isForgottenSource(owner, matched.id) ||
              suppressed.has(await purgeTargetDigest('conversation', matched.id))
            ) {
              return { result: { status: 'source-forgotten' } };
            }
            sourceConversationId ??= matched.id;
          }
        }
      }
    }
    const existingEvidence = Array.isArray(raw.memory.evidence) ? raw.memory.evidence : [];
    const mappedEvidence = sourceConversationId
      ? [
          { conversationId: sourceConversationId, excerpt: raw.memory.content.slice(0, 300) },
          ...existingEvidence.filter(ev => !(isRecord(ev) && ev.conversationId === sourceConversationId)),
        ]
      : existingEvidence;
    const memory = normalizeMemoryRecord({
      ...raw.memory,
      ...(sourceConversationId ? { sourceConversationId, evidence: mappedEvidence } : {}),
      id: context.lease.job.id,
      status: 'unreviewed',
      originClass: 'agent',
      createdAt,
      updatedAt: createdAt,
      validFrom: createdAt,
      ...(typeof raw.memory.reviewedPredecessorVersion === 'string' && raw.memory.reviewedPredecessorVersion
        ? { reviewedPredecessorVersion: raw.memory.reviewedPredecessorVersion }
        : {}),
      provenance: {
        ...(isRecord(raw.memory.provenance) ? raw.memory.provenance : {}),
        spiffeId: context.lease.job.origin?.actorId ?? 'background',
        recordedAt: createdAt,
      },
    } as any);
    const { id: _id, ...data } = memory;
    const committed = await this.workspace.data(
      owner,
      {
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'memory',
        operationId: `${context.lease.job.id}:memory`,
        data,
      },
      context,
    );
    if (!committed.committed || !committed.recordId)
      throw new JobExecutionError('MEMORY_WRITE_UNCONFIRMED', 'The DWN has not confirmed this memory proposal.');
    return {
      result: {
        status: 'saved-unreviewed',
        memoryId: committed.recordId,
        ...(sourceConversationId ? { conversationId: sourceConversationId } : {}),
      },
    };
  }
  async conversation(raw: unknown, context: JobExecutionContext): Promise<JobOutcome> {
    if (!isRecord(raw) || !isRecord(raw.session) || !Array.isArray(raw.session.messages))
      throw new JobExecutionError('INVALID_CONVERSATION_SYNC', 'Provide a conversation transcript.', false);
    const session = raw.session as unknown as McpSessionRecord;
    const rawList = session.messages!;
    const validMessages = rawList.filter(
      message =>
        ['user', 'assistant'].includes(message.role) && typeof message.content === 'string' && message.content.trim(),
    );
    const boundedMessages = validMessages.slice(0, 100);
    const omittedCount = rawList.length - boundedMessages.length;
    const owner = context.lease.ownerDid;
    if (
      context.lease.job.origin?.channel === 'mcp' &&
      !this.workspace.connectorHasScope(owner, context.lease.job.origin, 'conversation:sync', { requireExplicit: true })
    ) {
      throw new JobExecutionError(
        'INSUFFICIENT_SCOPE',
        'Syncing conversations requires explicit conversation:sync consent. Renew access to continue.',
        false,
      );
    }
    const source = ['claude', 'chatgpt', 'mcp'].includes(session.source ?? '') ? session.source! : 'mcp';
    const rawExternalId = String(session.externalId || session.id || '').trim();
    if (!rawExternalId || rawExternalId.length > 160) {
      throw new JobExecutionError(
        'INVALID_CONVERSATION_SYNC',
        'Conversation externalId must be between 1 and 160 characters.',
        false,
      );
    }
    const externalId = rawExternalId;
    const actorScope = context.lease.job.origin?.actorId ?? 'site';
    const key = hash(`${actorScope}\0${source}\0${externalId}`);
    const legacyKey = hash(`${source}\0${externalId}`);
    const createdAt = context.lease.job.createdAt;
    const title = `[${source === 'chatgpt' ? 'ChatGPT' : source === 'claude' ? 'Claude' : 'MCP'}] ${String(session.title || 'Conversation').slice(0, 140)}`;
    const checkpoint: {
      conversationId?: string;
      mirrored?: string[];
      captures?: Array<{ messageId: string; text: string }>;
    } = isRecord(context.lease.checkpoint) ? context.lease.checkpoint : {};
    if (!checkpoint.conversationId) {
      const allConversations = await this.workspace.capture.records(
        owner,
        BRIAND_PROTOCOL_URI,
        'conversation',
        context,
      );
      const scopedMatch = allConversations.filter(record => record.data.logicalId === `external-${key}`);
      const legacyMatch = scopedMatch.length
        ? scopedMatch
        : allConversations.filter(
            record =>
              (record.data.logicalId === `external-${legacyKey}` ||
                (record.data.externalSource === source && record.data.externalId === externalId)) &&
              (!record.data.externalActorId || record.data.externalActorId === actorScope),
          );
      if (legacyMatch.length > 1)
        throw new JobExecutionError(
          'CONVERSATION_SYNC_CONFLICT',
          'Multiple records claim this external conversation.',
          false,
        );
      if (legacyMatch[0]) checkpoint.conversationId = legacyMatch[0].id;
      else {
        const created = await this.workspace.data(
          owner,
          {
            operation: 'commit',
            module: BRIAND_PROTOCOL_URI,
            path: 'conversation',
            operationId: `external-conversation:${context.lease.job.id}:${key}`,
            data: {
              logicalId: `external-${key}`,
              externalActorId: actorScope,
              externalSource: source,
              externalId,
              title,
              createdAt,
              updatedAt: createdAt,
            },
          },
          context,
        );
        checkpoint.conversationId = created.recordId;
      }
      if (!checkpoint.conversationId)
        throw new JobExecutionError('SYNC_WRITE_UNCONFIRMED', 'The DWN has not confirmed this conversation.');
      context.checkpoint('conversation_saved', checkpoint);
    }
    const parent = await this.workspace.data(
      owner,
      { operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'conversation', recordId: checkpoint.conversationId },
      context,
    );
    const purges = await this.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'purge', context);
    const suppressed = suppressedDigestsFromPurgeRows(purges);
    if (!parent.records?.length || suppressed.has(await purgeTargetDigest('conversation', checkpoint.conversationId)))
      return {
        result: { status: 'source-forgotten', addedMessages: 0, acceptedCount: 0, duplicateCount: 0, omittedCount },
      };
    const existing = (await this.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'message', context)).filter(
      record => record.data.conversationId === checkpoint.conversationId,
    );
    const seenLogicalIds = new Set<string>();
    let acceptedCount = 0;
    let duplicateCount = 0;
    for (let index = 0; index < boundedMessages.length; index++) {
      const message = boundedMessages[index];
      const sourceMessageId = message.id || hash(`${index}\0${message.role}\0${message.content}`);
      const logicalId = `external-message-${hash(`${key}\0${sourceMessageId}`)}`;
      const legacyLogicalId = `external-message-${hash(`${legacyKey}\0${sourceMessageId}`)}`;
      if (seenLogicalIds.has(logicalId)) {
        duplicateCount += 1;
        continue;
      }
      seenLogicalIds.add(logicalId);
      const contentHash = hash(`${message.role}\0${message.content}`);
      const mirrorKey = `${logicalId}:${contentHash}`;
      if (checkpoint.mirrored?.includes(mirrorKey)) {
        duplicateCount += 1;
        continue;
      }
      const found = existing.find(
        record => record.data.logicalId === logicalId || record.data.logicalId === legacyLogicalId,
      );
      if (found && suppressed.has(await purgeTargetDigest('message', found.id))) continue;
      const operationId = `external-message:${hash(`${key}\0${sourceMessageId}\0${found?.dataCid ?? ''}\0${contentHash}`)}`;
      let messageId = found?.id;
      if (!found || found.data.content !== message.content || found.data.role !== message.role) {
        const timestamp =
          typeof message.createdAt === 'string' && Number.isFinite(Date.parse(message.createdAt))
            ? new Date(message.createdAt).toISOString()
            : new Date(Date.parse(createdAt) + index).toISOString();
        const data = {
          logicalId,
          conversationId: checkpoint.conversationId,
          externalMessageId: sourceMessageId,
          role: message.role,
          content: message.content,
          createdAt: found?.data.createdAt ?? timestamp,
        };
        const saved = await this.workspace.data(
          owner,
          {
            operation: 'commit',
            module: BRIAND_PROTOCOL_URI,
            path: 'message',
            operationId,
            data,
            ...(found ? { recordId: found.id, expectedDataCid: found.dataCid } : {}),
          },
          context,
        );
        if (!saved.committed || !saved.recordId)
          throw new JobExecutionError('SYNC_WRITE_UNCONFIRMED', 'The DWN has not confirmed a synced message.');
        messageId = saved.recordId;
        acceptedCount += 1;
      } else {
        duplicateCount += 1;
      }
      (checkpoint.mirrored ??= []).push(mirrorKey);
      if (message.role === 'user' && messageId) (checkpoint.captures ??= []).push({ messageId, text: message.content });
      context.checkpoint('messages_saved', checkpoint);
    }
    const origin = context.lease.job.origin;
    const allowCaptureFollowups =
      origin?.channel !== 'mcp' || this.workspace.connectorHasScope(owner, origin, 'module:prepare');
    return {
      result: {
        status: 'conversation-synced',
        conversationId: checkpoint.conversationId,
        externalId,
        messageCount: boundedMessages.length,
        acceptedCount,
        duplicateCount,
        omittedCount,
      },
      ...(allowCaptureFollowups
        ? {
            followups: (checkpoint.captures ?? []).map(capture => ({
              kind: 'capture.records' as const,
              title: 'Organize connected conversation data',
              idempotencyKey: `capture-sync:${hash(origin?.actorId ?? '').slice(0, 16)}:${capture.messageId}:${hash(capture.text).slice(0, 16)}`,
              input: {
                source: 'mcp',
                sourceId: capture.messageId,
                messageId: capture.messageId,
                conversationId: checkpoint.conversationId,
                actorId: origin?.actorId,
                text: capture.text,
              },
            })),
          }
        : {}),
    };
  }
}
