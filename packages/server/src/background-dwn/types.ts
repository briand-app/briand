import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Enbox } from '@enbox/api';
import type { RecordsWriteMessage } from '@enbox/dwn-sdk-js';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import type { ProtocolBundle } from '@briand/shared/record-schema';

export class BackgroundDwnError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface BackgroundDwnStoreOptions {
  ownerDid: string;
  path: string;
  /** `verify` asks the owner's DWN whether the session's permissions still stand, instead of leaving that to the operation's reply. */
  acquire: (
    operation?: BackgroundDataOperation,
    verify?: boolean,
  ) => Promise<{ enbox: Enbox; allowedModules: readonly string[] }>;
  resolveBundle: (module: string, enbox: Enbox) => Promise<ProtocolBundle | undefined>;
}

export interface PreparedWrite {
  operation_id: string;
  kind: 'write' | 'delete';
  digest: string;
  record_id: string;
  data_cid: string;
  message_json: string;
  encrypted_data: Uint8Array;
  state: 'prepared' | 'committed' | 'forgotten';
  expected_data_cid: string | null;
  delegate_did?: string | null;
}

export interface RecordVersionInfo {
  cid: string;
  descriptor: RecordsWriteMessage['descriptor'];
  contextId?: string;
}

export interface OutboxContext {
  readonly db: DatabaseSync;
  readonly importedDefinitions: WeakMap<Enbox, Set<string>>;
  readonly resolveBundle: (module: string, enbox: Enbox) => Promise<ProtocolBundle | undefined>;
  runSingleFlight: (key: string, fn: () => Promise<BackgroundDataResult>) => Promise<BackgroundDataResult>;
}

export const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

export function preparedMessageDelegateDid(prepared: {
  delegate_did?: string | null;
  message_json: string;
}): string | undefined {
  if (typeof prepared.delegate_did === 'string' && prepared.delegate_did) return prepared.delegate_did;
  try {
    const msg = JSON.parse(prepared.message_json) as {
      authorization?: { authorDelegatedGrant?: { descriptor?: { recipient?: unknown } } };
    };
    const recipient = msg?.authorization?.authorDelegatedGrant?.descriptor?.recipient;
    return typeof recipient === 'string' && recipient ? recipient : undefined;
  } catch {
    return undefined;
  }
}

export function remoteError(status: number): BackgroundDwnError {
  if (status === 413) {
    return new BackgroundDwnError('This record is too large for your Enbox Node.', 'DWN_PAYLOAD_TOO_LARGE', 413);
  }
  if (status === 507 || status === 402) {
    return new BackgroundDwnError(
      'Your Enbox Node storage quota is full. Add storage in Enbox Wallet.',
      'DWN_STORAGE_FULL',
      507,
    );
  }
  const refused = status === 401 || status === 403;
  // `refused` marks the DWN's own answer that the permission no longer stands.
  return Object.assign(
    new BackgroundDwnError(
      refused
        ? 'Background wallet permission expired or was revoked.'
        : 'The DWN could not confirm this operation. It will be reconciled before retrying.',
      refused ? 'BACKGROUND_PERMISSION_REQUIRED' : 'DWN_UNAVAILABLE',
      refused ? 403 : 503,
    ),
    { refused },
  );
}
