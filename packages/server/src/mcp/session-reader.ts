import { createHash } from 'node:crypto';
import type { Enbox } from '@enbox/api';
import {
  SessionDocument,
  projectSessionMessages,
  type SessionConversation,
  type SessionMessageLike,
  type SessionSnapshot,
} from '@briand/shared/session-crdt';
import {
  MAX_SESSION_DELTA_BYTES,
  SESSION_PROTOCOL_URI,
  SessionProtocol,
  type SessionAnchorData,
} from '@briand/shared/session-protocol';

const MAX_SESSION_ANCHORS = 10_000;
const MAX_SESSION_DELTAS_PER_CONVERSATION = 10_000;
const MAX_SESSION_BYTES_PER_CONVERSATION = 16 * 1024 * 1024;

function isValidIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
}

export function sessionConversationKey(ownerDid: string, conversationId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([ownerDid, conversationId]))
    .digest('hex');
}

export function isPermissionError(error: unknown): boolean {
  const err = error as
    | { status?: { code?: number } | number; statusCode?: number; code?: string; name?: string }
    | undefined;
  const numericStatus =
    typeof err?.status === 'number'
      ? err.status
      : typeof err?.status?.code === 'number'
        ? err.status.code
        : typeof err?.statusCode === 'number'
          ? err.statusCode
          : undefined;
  if (numericStatus === 401 || numericStatus === 403) return true;
  if (err?.name === 'PermissionGrantNotFoundError') return true;
  if (
    ['REVOKED', 'NO_DELEGATED_SESSION', 'BACKGROUND_PERMISSION_REQUIRED', 'FORBIDDEN_SCOPE'].includes(err?.code ?? '')
  ) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /\b(401|403|unauthorized|forbidden|permission\s*grant|revoked)\b/i.test(msg);
}

/**
 * Reads and merges durable Session CRDT (`session` + `session/delta`) snapshots from an Enbox
 * session using the exact same anchor validation, conversationKey binding, frame guards, and
 * `SessionDocument` replay rules as `apps/web/src/conversation-crdt.ts`.
 *
 * Returns `crdtAuthorized: false` on a 401/403 permission denial (e.g. a grant that lacks
 * session CRDT paths), and rethrows transient provider/network errors so callers never mask
 * outages as absent CRDT history.
 */
export async function readSessionSnapshotsFromEnbox(
  enbox: Enbox,
  targetConversationIds?: readonly string[],
): Promise<{ snapshots: Record<string, SessionSnapshot>; crdtAuthorized: boolean }> {
  const ownerDid = enbox.connectedDid;
  const typed = enbox.using(SessionProtocol);
  const filterSet = targetConversationIds ? new Set(targetConversationIds.filter(isValidIdentifier)) : undefined;
  if (filterSet && filterSet.size === 0) {
    return { snapshots: {}, crdtAuthorized: true };
  }

  interface Anchor {
    id: string;
    contextId: string;
    conversationId: string;
  }
  const grouped = new Map<string, Map<string, Anchor>>();
  const assigned = new Map<string, string>();
  const keys = new Map<string, string>();

  const collectAnchors = async (queryFilter?: { tags: { conversationKey: string } }) => {
    const page = await typed.records.query('session', {
      from: ownerDid,
      ...(queryFilter ? { filter: queryFilter } : {}),
      pagination: { limit: 100 },
    });
    let seen = 0;
    for await (const record of page) {
      if (++seen > MAX_SESSION_ANCHORS) break;
      const value = (await record.value()) as Partial<SessionAnchorData> | undefined;
      if (
        record.module !== SESSION_PROTOCOL_URI ||
        record.modulePath !== 'session' ||
        !value ||
        typeof value !== 'object' ||
        value.schemaVersion !== 1 ||
        !isValidIdentifier(value.conversationId)
      ) {
        continue;
      }
      if (filterSet && !filterSet.has(value.conversationId)) continue;
      let key = keys.get(value.conversationId);
      if (!key) {
        key = sessionConversationKey(ownerDid, value.conversationId);
        keys.set(value.conversationId, key);
      }
      if (record.tags?.conversationKey !== key) continue;
      const prior = assigned.get(record.id);
      if (prior && prior !== value.conversationId) continue;
      const anchors = grouped.get(value.conversationId) ?? new Map<string, Anchor>();
      if (anchors.size >= 64 && !anchors.has(record.id)) continue;
      anchors.set(record.id, { id: record.id, contextId: record.contextId, conversationId: value.conversationId });
      grouped.set(value.conversationId, anchors);
      assigned.set(record.id, value.conversationId);
    }
  };

  try {
    if (filterSet && filterSet.size <= 8) {
      for (const convId of filterSet) {
        const key = sessionConversationKey(ownerDid, convId);
        keys.set(convId, key);
        await collectAnchors({ tags: { conversationKey: key } });
      }
    } else {
      await collectAnchors();
    }
  } catch (error) {
    if (isPermissionError(error)) {
      return { snapshots: {}, crdtAuthorized: false };
    }
    throw error;
  }

  const snapshots: Record<string, SessionSnapshot> = {};
  for (const [conversationId, anchorMap] of grouped) {
    const anchors = [...anchorMap.values()].sort((a, b) => a.id.localeCompare(b.id));
    const doc = new SessionDocument(conversationId);
    let deltaCount = 0;
    let totalBytes = 0;
    const seenDeltas = new Set<string>();
    const frames: Array<{ recordId: string; data: Uint8Array; messageTimestamp?: string }> = [];

    try {
      for (const anchor of anchors) {
        const deltaPage = await typed.records.query('session/delta', {
          from: ownerDid,
          within: anchor.contextId,
          pagination: { limit: 100 },
        });
        for await (const record of deltaPage) {
          if (
            record.module !== SESSION_PROTOCOL_URI ||
            record.modulePath !== 'session/delta' ||
            record.parentId !== anchor.id
          ) {
            continue;
          }
          if (seenDeltas.has(record.id)) continue;
          if (++deltaCount > MAX_SESSION_DELTAS_PER_CONVERSATION) break;
          const frame = await record.value();
          if (
            !(frame instanceof Uint8Array) ||
            frame.byteLength === 0 ||
            frame.byteLength > MAX_SESSION_DELTA_BYTES ||
            record.squash
          ) {
            continue;
          }
          totalBytes += frame.byteLength;
          if (totalBytes > MAX_SESSION_BYTES_PER_CONVERSATION) break;
          seenDeltas.add(record.id);
          frames.push({
            recordId: record.id,
            data: frame,
            ...(record.timestamp ? { messageTimestamp: record.timestamp } : {}),
          });
        }
      }
    } catch (error) {
      if (isPermissionError(error)) {
        return { snapshots: {}, crdtAuthorized: false };
      }
      throw error;
    }

    // Apply in deterministic order matching durable replay.
    frames.sort(
      (a, b) =>
        (a.messageTimestamp ?? '').localeCompare(b.messageTimestamp ?? '') || a.recordId.localeCompare(b.recordId),
    );
    for (const frame of frames) {
      try {
        doc.applyDurable(frame.data, {
          recordId: frame.recordId,
          ...(frame.messageTimestamp ? { messageTimestamp: frame.messageTimestamp } : {}),
        });
      } catch {
        // Skip corrupt frame rather than crashing unrelated reads.
      }
    }
    snapshots[conversationId] = doc.snapshot();
  }

  return { snapshots, crdtAuthorized: true };
}

/**
 * Projects native messages for a conversation using its CRDT `SessionSnapshot` when present,
 * or deterministic native ordering (`createdAt`, then `id`) when no CRDT anchor exists.
 */
export function projectConversationForSearch<T extends SessionMessageLike>(
  conversation: SessionConversation,
  nativeMessages: readonly T[],
  snapshot?: SessionSnapshot,
): { title: string; deleted: boolean; messages: T[]; crdtBacked: boolean } {
  if (snapshot) {
    const title = snapshot.hasExplicitTitle && snapshot.title ? snapshot.title : conversation.title;
    if (snapshot.deleted) {
      return { title, deleted: true, messages: [], crdtBacked: true };
    }
    return {
      title,
      deleted: false,
      messages: projectSessionMessages(snapshot, nativeMessages),
      crdtBacked: true,
    };
  }
  const local = nativeMessages
    .filter(
      item =>
        item.conversationId === conversation.id &&
        (item.role === 'user' || item.role === 'assistant') &&
        isValidIdentifier(item.id),
    )
    .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || '') || a.id.localeCompare(b.id));
  return {
    title: conversation.title,
    deleted: false,
    messages: local,
    crdtBacked: false,
  };
}
