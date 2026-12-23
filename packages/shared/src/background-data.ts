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

export interface BackgroundDataOperationMeta {
  readonly readOnly: boolean;
  readonly kind: BackgroundDataOperationKind;
  readonly retryWithBackupSession: boolean;
}

/** Canonical per-operation metadata shared across worker, outbox, coordinator, and workspace layers. */
export const BACKGROUND_DATA_OPERATION_META: Readonly<
  Record<BackgroundDataOperationName, BackgroundDataOperationMeta>
> = {
  status: { readOnly: true, kind: 'control', retryWithBackupSession: false },
  'check-access': { readOnly: true, kind: 'control', retryWithBackupSession: false },
  query: { readOnly: true, kind: 'read', retryWithBackupSession: true },
  exists: { readOnly: true, kind: 'read', retryWithBackupSession: true },
  'read-record': { readOnly: true, kind: 'read', retryWithBackupSession: true },
  attachment: { readOnly: true, kind: 'read', retryWithBackupSession: true },
  'read-file': { readOnly: true, kind: 'read', retryWithBackupSession: true },
  'notebook-read': { readOnly: true, kind: 'read', retryWithBackupSession: true },
  'session-snapshots': { readOnly: true, kind: 'read', retryWithBackupSession: true },
  commit: { readOnly: false, kind: 'write', retryWithBackupSession: false },
  'write-attachment': { readOnly: false, kind: 'write', retryWithBackupSession: false },
  'write-file': { readOnly: false, kind: 'write', retryWithBackupSession: false },
  'promote-attachment-to-file': { readOnly: false, kind: 'write', retryWithBackupSession: false },
  'notebook-write': { readOnly: false, kind: 'write', retryWithBackupSession: false },
  delete: { readOnly: false, kind: 'delete', retryWithBackupSession: false },
};

export function getBackgroundDataOperationMeta(
  op: BackgroundDataOperation | BackgroundDataOperationName,
): BackgroundDataOperationMeta {
  return BACKGROUND_DATA_OPERATION_META[typeof op === 'string' ? op : op.operation];
}

export function isReadOnlyBackgroundOperation(op: BackgroundDataOperation | BackgroundDataOperationName): boolean {
  return getBackgroundDataOperationMeta(op).readOnly;
}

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
