import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import type { MemoryMcpDataStore } from '../server/types.js';

export interface FetchedRecordData {
  id: string;
  protocol: string;
  path: string;
  contextId?: string;
  parentContextId?: string;
  data: Record<string, unknown>;
  updatedAt?: string;
  citationUrl?: string;
}

export type ParsedSearchItemId =
  | { type: 'memory'; memoryId: string }
  | { type: 'profile' }
  | { type: 'record'; protocol: string; path: string; recordId: string; parentContextId?: string }
  | { type: 'record_handle'; handle: string }
  | { type: 'session'; conversationId: string; messageId?: string; matchOffset?: number };

export function encodeSearchMemoryId(memoryId: string): string {
  return `mem:${encodeURIComponent(memoryId)}`;
}

export function encodeSearchRecordId(
  store: MemoryMcpDataStore,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  path: string,
  recordId: string,
  parentContextId?: string,
): string {
  const payload = parentContextId ? [protocol, path, recordId, parentContextId] : [protocol, path, recordId];
  const compact = `rec:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
  if (compact.length <= 512) return compact;
  if (store.putSearchHandle) {
    return store.putSearchHandle({
      ownerDid: entry.ownerDid,
      connectorEntryId: entry.entryId,
      target: { protocol, path, recordId, ...(parentContextId ? { parentContextId } : {}) },
    });
  }
  return compact;
}

export function encodeSearchSessionId(conversationId: string, messageId?: string, matchOffset?: number): string {
  if (!messageId && matchOffset === undefined) {
    return `sess:${encodeURIComponent(conversationId)}`;
  }
  const payload =
    matchOffset !== undefined ? [conversationId, messageId ?? '', matchOffset] : [conversationId, messageId ?? ''];
  return `sess:v2:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
}

export function parseSearchItemId(rawId: string): ParsedSearchItemId | undefined {
  const trimmed = rawId.trim();
  if (!trimmed || trimmed.length > 1024) return undefined;
  if (trimmed === 'profile:self') return { type: 'profile' };
  if (trimmed.startsWith('mem:')) {
    try {
      const memoryId = decodeURIComponent(trimmed.slice(4)).trim();
      if (!memoryId || memoryId.length > 256) return undefined;
      return { type: 'memory', memoryId };
    } catch {
      return undefined;
    }
  }
  if (trimmed.startsWith('sess:v2:')) {
    try {
      const decoded = JSON.parse(Buffer.from(trimmed.slice(8), 'base64url').toString('utf8'));
      if (!Array.isArray(decoded) || (decoded.length !== 2 && decoded.length !== 3)) return undefined;
      const [conversationId, messageId, matchOffset] = decoded;
      if (typeof conversationId !== 'string' || !conversationId.trim() || conversationId.length > 256) return undefined;
      if (messageId !== undefined && messageId !== '' && (typeof messageId !== 'string' || messageId.length > 256)) {
        return undefined;
      }
      if (matchOffset !== undefined && (!Number.isSafeInteger(matchOffset) || matchOffset < 0)) return undefined;
      return {
        type: 'session',
        conversationId: conversationId.trim(),
        ...(typeof messageId === 'string' && messageId.trim() ? { messageId: messageId.trim() } : {}),
        ...(matchOffset !== undefined ? { matchOffset } : {}),
      };
    } catch {
      return undefined;
    }
  }
  if (trimmed.startsWith('sess:')) {
    try {
      const conversationId = decodeURIComponent(trimmed.slice(5)).trim();
      if (!conversationId || conversationId.length > 256) return undefined;
      return { type: 'session', conversationId };
    } catch {
      return undefined;
    }
  }
  if (/^rec-h:[a-f0-9]{32}$/.test(trimmed)) return { type: 'record_handle', handle: trimmed };
  if (trimmed.startsWith('rec:')) {
    try {
      const decoded = JSON.parse(Buffer.from(trimmed.slice(4), 'base64url').toString('utf8'));
      if (!Array.isArray(decoded) || (decoded.length !== 3 && decoded.length !== 4)) return undefined;
      const [protocol, path, recordId, parentContextId] = decoded;
      if (
        typeof protocol !== 'string' ||
        !protocol.trim() ||
        protocol.length > 1024 ||
        typeof path !== 'string' ||
        !path.trim() ||
        path.length > 256 ||
        typeof recordId !== 'string' ||
        !recordId.trim() ||
        recordId.length > 256
      ) {
        return undefined;
      }
      if (
        parentContextId !== undefined &&
        (typeof parentContextId !== 'string' || !parentContextId.trim() || parentContextId.length > 600)
      ) {
        return undefined;
      }
      return {
        type: 'record',
        protocol: protocol.trim(),
        path: path.trim(),
        recordId: recordId.trim(),
        ...(parentContextId ? { parentContextId: parentContextId.trim() } : {}),
      };
    } catch {
      return undefined;
    }
  }
  return undefined;
}
