import {
  BRIAND_PROTOCOL_URI as SESSION_PROTOCOL_URI,
  BriandProtocol as SessionProtocol,
  MAX_SESSION_DELTA_BYTES,
  type SessionAnchorData,
} from './briand-protocol.js';
import { sha256Hex } from './capability-contract.js';

export { SESSION_PROTOCOL_URI, SessionProtocol, MAX_SESSION_DELTA_BYTES, type SessionAnchorData };

export const MAX_SESSION_ANCHORS = 10_000;
export const MAX_SESSION_CONVERSATIONS = 5_000;
export const MAX_SESSION_ANCHORS_PER_CONVERSATION = 64;
export const MAX_SESSION_DELTAS_PER_CONVERSATION = 10_000;
export const MAX_SESSION_BYTES_PER_CONVERSATION = 16 * 1024 * 1024;
export const SESSION_QUERY_PAGE_LIMIT = 100;

export function isValidSessionIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
}

/** Deterministic SHA-256 tag binding a session anchor to `(ownerDid, conversationId)`. */
export async function sessionConversationKey(ownerDid: string, conversationId: string): Promise<string> {
  return sha256Hex(JSON.stringify([ownerDid, conversationId]));
}

export function isValidSessionAnchorRecord(
  record: { module?: string; modulePath?: string },
  value: unknown,
): value is SessionAnchorData {
  if (record.module !== SESSION_PROTOCOL_URI || record.modulePath !== 'session') return false;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<SessionAnchorData>;
  return candidate.schemaVersion === 1 && isValidSessionIdentifier(candidate.conversationId);
}

export function isSessionDeltaRecord(
  record: { module?: string; modulePath?: string; parentId?: string },
  anchorId: string,
): boolean {
  return (
    record.module === SESSION_PROTOCOL_URI && record.modulePath === 'session/delta' && record.parentId === anchorId
  );
}

/**
 * Validates a decoded `session/delta` CRDT frame payload and record metadata.
 * Rejects non-Uint8Array payloads, empty (`byteLength === 0`) frames, oversized frames,
 * and cross-anchor squash records.
 */
export function isValidSessionDeltaFrame(frame: unknown, options?: { squash?: boolean }): frame is Uint8Array {
  return (
    frame instanceof Uint8Array &&
    frame.byteLength > 0 &&
    frame.byteLength <= MAX_SESSION_DELTA_BYTES &&
    !options?.squash
  );
}
