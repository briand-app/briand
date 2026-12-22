import type { JsonData, RecordType } from '@briand/shared/briand-protocol';
import type { ModuleAccess, ProtocolBundle } from '@briand/shared/record-schema';

export interface BrowserSnapshot {
  phase: 'initializing' | 'disconnected' | 'connecting' | 'connected' | 'error';
  did?: string;
  delegateDid?: string;
  connection?: 'active' | 'expiring-soon' | 'definition-outdated' | 'expired' | 'revoked' | 'tenant-inactive' | 'none';
  expiresAt?: string;
  error?: string;
  pendingSync?: number;
}

export type CoreDefinitionStatus = 'match' | 'outdated' | 'tenant-inactive' | 'unauthorized';
export type CoreAccessStatus = 'ok' | 'expired' | 'definition-outdated' | 'tenant-inactive';

export function isTenantInactiveStatusDetail(detail: unknown): boolean {
  return typeof detail === 'string' && /\b(?:not an active tenant|tenant\b[^.\n]*\bsuspended)\b/i.test(detail);
}

export class BrowserDataError extends Error {
  constructor(
    message: string,
    public status = 500,
  ) {
    super(message);
    this.name = 'BrowserDataError';
  }
}

export interface BrowserRecordEvent {
  owner: string;
  type: RecordType;
  id: string;
  record?: JsonData & { id: string };
  deleted?: boolean;
}

export type ApprovedBundle = ProtocolBundle & { walletAccess?: ModuleAccess };

export interface PendingRecord {
  protocol?: 'core' | 'attachments' | 'sessions';
  type: RecordType | 'attachment' | 'session' | 'session/delta';
  id: string;
  version?: string;
}

export interface EnboxRpcLike {
  sendDwnRequest?: (req: any) => Promise<any>;
}

export interface DecodedRecordRow<T> {
  id: string;
  contextId?: string;
  dateCreated: string;
  timestamp: string;
  dataCid?: string;
  value: T;
}

export const ACCESS_RANK: Record<ModuleAccess, number> = { read: 1, write: 2, delete: 3 };
export const REMOTE_GRANT_SYNC_COOLDOWN_MS = 15_000;

export const flatten = <T>(record: { id: string; data: JsonData }): T => ({ ...record.data, id: record.id }) as T;
export const nowIso = (): string => new Date().toISOString();
export const corePending = (item: PendingRecord): boolean => item.protocol === undefined || item.protocol === 'core';
export const pendingVersion = (record: { timestamp: string; dataCid?: string }): string =>
  record.timestamp + ':' + (record.dataCid || '');
