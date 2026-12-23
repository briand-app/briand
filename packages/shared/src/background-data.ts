/** Trusted background data operations. The worker binds owner and delegate;
 * neither can be selected by a model or by a generated application. */
export type BackgroundDataOperation = (
  | { operation: 'status' }
  | { operation: 'check-access'; module: string; access: 'read' | 'write' | 'delete' }
  | { operation: 'attachment'; recordId: string; rawTextMaxBytes?: number }
  | {
      operation: 'write-attachment';
      operationId: string;
      filename: string;
      mimeType: string;
      data: string;
      uploadId?: string;
    }
  | {
      operation: 'write-file';
      operationId: string;
      name: string;
      mediaType: string;
      data: string;
      description?: string;
    }
  | {
      operation: 'promote-attachment-to-file';
      operationId: string;
      attachmentRecordId: string;
      name?: string;
      description?: string;
    }
  | { operation: 'read-file'; recordId: string; maxBytes?: number }
  | { operation: 'notebook-read'; pageContextId: string }
  | {
      operation: 'notebook-write';
      operationId: string;
      pageContextId: string;
      mode: 'create' | 'append' | 'replace';
      text: string;
    }
  | { operation: 'session-snapshots'; conversationIds?: string[] }
  | { operation: 'read-record'; module: string; path?: string; recordId: string; parentContextId?: string }
  | {
      operation: 'query';
      module: string;
      path: string;
      limit?: number;
      cursor?: unknown;
      recordId?: string;
      parentContextId?: string;
      tags?: Record<string, string>;
    }
  | { operation: 'exists'; module: string; recordId: string; path?: string }
  | {
      operation: 'delete';
      module: string;
      path: string;
      operationId: string;
      recordId: string;
      expectedDataCid: string;
    }
  | {
      operation: 'commit';
      module: string;
      path: string;
      operationId: string;
      data: Record<string, unknown>;
      recordId?: string;
      expectedDataCid?: string;
      parentContextId?: string;
      tags?: Record<string, string>;
    }
) & { sourceJobId?: string };

export type BackgroundDataOperationName = BackgroundDataOperation['operation'];
export type BackgroundDataOperationKind = 'read' | 'write' | 'delete' | 'control';
export type BackgroundDataOperationMeta = Readonly<{
  readOnly: boolean;
  kind: BackgroundDataOperationKind;
  retryWithBackupSession: boolean;
}>;

const OP_KINDS = {
  control: ['status', 'check-access'],
  read: ['query', 'exists', 'read-record', 'attachment', 'read-file', 'notebook-read', 'session-snapshots'],
  write: ['commit', 'write-attachment', 'write-file', 'promote-attachment-to-file', 'notebook-write'],
  delete: ['delete'],
} as const satisfies Record<BackgroundDataOperationKind, readonly BackgroundDataOperationName[]>;
type CoveredOp =
  Exclude<BackgroundDataOperationName, (typeof OP_KINDS)[BackgroundDataOperationKind][number]> extends never
    ? BackgroundDataOperationName
    : never;

/** Canonical per-operation metadata shared across worker, outbox, coordinator, and workspace layers. */
export const BACKGROUND_DATA_OPERATION_META = Object.fromEntries(
  (Object.entries(OP_KINDS) as [BackgroundDataOperationKind, readonly BackgroundDataOperationName[]][]).flatMap(
    ([kind, ops]) => {
      const m: BackgroundDataOperationMeta = {
        readOnly: kind === 'control' || kind === 'read',
        kind,
        retryWithBackupSession: kind === 'read',
      };
      return ops.map(op => [op, m]);
    },
  ),
) as Readonly<Record<CoveredOp, BackgroundDataOperationMeta>>;

export const getBackgroundDataOperationMeta = (
  op: BackgroundDataOperation | BackgroundDataOperationName,
): BackgroundDataOperationMeta => BACKGROUND_DATA_OPERATION_META[typeof op === 'string' ? op : op.operation];

export const isReadOnlyBackgroundOperation = (op: BackgroundDataOperation | BackgroundDataOperationName): boolean =>
  getBackgroundDataOperationMeta(op).readOnly;

export interface BackgroundDataRecord {
  id: string;
  module: string;
  path: string;
  data: Record<string, unknown>;
  dataCid: string;
  contextId?: string;
  parentContextId?: string;
  createdAt: string;
  updatedAt: string;
}
export interface BackgroundDataResult {
  ready?: boolean;
  exists?: boolean;
  modules?: string[];
  records?: BackgroundDataRecord[];
  record?: BackgroundDataRecord;
  cursor?: unknown;
  sessionSnapshots?: Record<string, import('./session-crdt.js').SessionSnapshot>;
  recordId?: string;
  dataCid?: string;
  committed?: true;
  deleted?: true;
  attachment?: { filename: string; mimeType: string; size: number; data?: string; text?: string; coverage?: string };
  attachmentRef?: {
    recordId: string;
    dataCid?: string;
    filename: string;
    mimeType: string;
    size: number;
    sha256: string;
  };
  fileRef?: import('./files-protocol.js').PortableFileRef;
  file?: {
    recordId: string;
    contentRecordId?: string;
    name: string;
    mediaType: string;
    byteLength: number;
    sha256?: string;
    data?: string;
  };
  notebookPage?: { pageContextId: string; text: string; deltaCount: number; deltaRecordId?: string };
}
