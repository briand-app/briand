import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DwnInterface } from '@enbox/agent';
import type { Enbox } from '@enbox/api';
import {
  ENCRYPTION_CONTROL_AUDIENCE_PATH,
  getRoleAudienceContextId,
  resolveModuleGraph,
  authoredModuleDefinitionsEqual,
  type RecordsWriteMessage,
  type RecordsDeleteMessage,
} from '@enbox/dwn-sdk-js';
import type {
  BackgroundDataOperation,
  BackgroundDataRecord,
  BackgroundDataResult,
} from '@briand/shared/background-data';
import {
  canonicalJson,
  isRecord,
  orderBySchema,
  protocolPaths,
  type ProtocolBundle,
} from '@briand/shared/record-schema';
import { hasCurrentModuleGrants } from './mcp/delegated-dwn-store.js';
import { isCrdtDeltaPath } from './mcp/record-cursor.js';
import { readSessionSnapshotsFromEnbox } from './mcp/session-reader.js';
import { SESSION_PROTOCOL_URI } from '@briand/shared/session-protocol';
import { validateImportedSchema } from './schema-validation.js';
import { AttachmentProtocol, ATTACHMENT_PROTOCOL_URI, attachmentCodec } from '@briand/shared/attachment-protocol';
import { FILES_PROTOCOL_URI, MAX_BACKGROUND_FILE_BYTES, type PortableFileRef } from '@briand/shared/files-protocol';
import {
  classifyNotebookWriteResult,
  hydrateNotebookText,
  NOTEBOOK_PROTOCOL_URI,
  notebookSquashFloorTimestamp,
  planNotebookEdit,
  type NotebookDeltaRecord,
} from '@briand/shared/notebook-crdt';
import { findModule } from '@briand/shared/module-directory';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import {
  attachmentFilename,
  isTextAttachment,
  MAX_ATTACHMENT_ANALYSIS_BYTES,
  MAX_ATTACHMENT_TEXT_CHARS,
  MAX_BACKGROUND_ATTACHMENT_BYTES,
  MAX_CODE_TEXT_ATTACHMENT_BYTES,
  sniffImageMimeType,
  validateBackgroundTextAttachment,
} from '@briand/shared/attachments';

export class BackgroundDwnError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
interface PreparedWrite {
  operation_id: string;
  digest: string;
  record_id: string;
  data_cid: string;
  message_json: string;
  encrypted_data: Uint8Array;
  state: 'prepared' | 'committed' | 'forgotten';
  expected_data_cid: string | null;
  delegate_did?: string | null;
}
function preparedMessageDelegateDid(prepared: PreparedWrite): string | undefined {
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
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/** Per-account worker outbox. A signed, encrypted RecordsWrite is durably saved
 * BEFORE it is sent; retries replay that exact record instead of minting a new
 * ID. Remote read-back, including after an ambiguous timeout, establishes the
 * commit receipt. No simulated accepted response can mark a write complete. */
export class BackgroundDwnStore {
  private readonly db: DatabaseSync;
  private readonly inFlight = new Map<string, Promise<BackgroundDataResult>>();
  private readonly importedDefinitions = new WeakMap<Enbox, Set<string>>();
  constructor(
    private readonly options: {
      ownerDid: string;
      path: string;
      /** `verify` asks the owner's DWN whether the session's permissions still stand, instead of leaving that to the operation's reply. */
      acquire: (
        operation?: BackgroundDataOperation,
        verify?: boolean,
      ) => Promise<{ enbox: Enbox; allowedModules: readonly string[] }>;
      resolveBundle: (module: string, enbox: Enbox) => Promise<ProtocolBundle | undefined>;
    },
  ) {
    if (options.path !== ':memory:') mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(options.path);
    if (options.path !== ':memory:') chmodSync(options.path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS background_dwn_outbox (
        operation_id TEXT PRIMARY KEY, digest TEXT NOT NULL, record_id TEXT NOT NULL,
        data_cid TEXT NOT NULL, message_json TEXT NOT NULL, encrypted_data BLOB NOT NULL,
        state TEXT NOT NULL, expected_data_cid TEXT, created_at TEXT NOT NULL, committed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS background_dwn_deletes (
        operation_id TEXT PRIMARY KEY, digest TEXT NOT NULL, record_id TEXT NOT NULL,
        message_json TEXT NOT NULL, committed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS background_dwn_job_operations (job_id TEXT NOT NULL, operation_id TEXT NOT NULL, PRIMARY KEY(job_id,operation_id));
      CREATE TABLE IF NOT EXISTS background_dwn_forgotten_jobs (job_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS background_dwn_forgotten_records (record_id TEXT PRIMARY KEY);`);
    const outboxCols = this.db.prepare('PRAGMA table_info(background_dwn_outbox)').all() as Array<{ name?: string }>;
    if (!outboxCols.some(col => col.name === 'delegate_did')) {
      this.db.exec('ALTER TABLE background_dwn_outbox ADD COLUMN delegate_did TEXT');
    }
  }
  /** `timing.sessionMs` receives how long validating the wallet session took, apart from the operation itself. */
  async execute(
    op: BackgroundDataOperation,
    assertActive: () => void = () => {},
    timing?: { sessionMs?: number },
  ): Promise<BackgroundDataResult> {
    const outerActive = assertActive;
    assertActive = () => {
      outerActive();
      if (
        op.sourceJobId &&
        this.db.prepare('SELECT 1 FROM background_dwn_forgotten_jobs WHERE job_id=?').get(op.sourceJobId)
      )
        throw new BackgroundDwnError('This source was forgotten.', 'SOURCE_FORGOTTEN', 410);
      if (
        'recordId' in op &&
        op.recordId &&
        this.db.prepare('SELECT 1 FROM background_dwn_forgotten_records WHERE record_id=?').get(op.recordId)
      )
        throw new BackgroundDwnError('This record was forgotten.', 'SOURCE_FORGOTTEN', 410);
    };
    assertActive();
    // The DWN refuses a revoked or expired permission on the request itself, so nothing is asked of it first:
    // asking before every request took most of each request's time and told us nothing the reply does not.
    // Only `check-access`, whose whole purpose is to ask, asks. A write also confirms its own grant just before
    // it is sent (`currentWriteGrant`), because a message signed before a revocation would still be admitted.
    const asked = op.operation === 'check-access';
    const acquire = async (verify: boolean) => {
      const acquiring = Date.now();
      const session = await this.options.acquire(op, verify).finally(() => {
        if (timing) timing.sessionMs = (timing.sessionMs ?? 0) + Date.now() - acquiring;
      });
      if (session.enbox.connectedDid !== this.options.ownerDid || !session.enbox.delegateDid)
        throw new BackgroundDwnError('Background session belongs to a different owner.', 'WRONG_BACKGROUND_OWNER', 403);
      return session;
    };
    const session = await acquire(asked);
    try {
      return await this.perform(op, assertActive, session.enbox, session.allowedModules);
    } catch (error) {
      if (asked || !(error instanceof BackgroundDwnError) || !(error as { refused?: boolean }).refused) throw error;
      // Refused. Now ask, which finds a session that still stands (the worker remembers which one was refused and
      // passes over it from here on). The operation is then made again on that session: a read always, a write
      // when the refusal came before anything was sent. When no session stands, the DWN's refusal is the answer.
      const standing = await acquire(true).catch(() => undefined);
      const unsent = Boolean((error as { unsent?: boolean }).unsent);
      if (
        !standing ||
        !(
          op.operation === 'query' ||
          op.operation === 'exists' ||
          op.operation === 'attachment' ||
          op.operation === 'read-file' ||
          op.operation === 'notebook-read' ||
          unsent
        )
      )
        throw error;
      return this.perform(op, assertActive, standing.enbox, standing.allowedModules);
    }
  }
  private async perform(
    op: BackgroundDataOperation,
    assertActive: () => void,
    enbox: Enbox,
    allowedModules: readonly string[],
  ): Promise<BackgroundDataResult> {
    if (op.operation === 'status') return { ready: true, modules: [...allowedModules] };
    if (op.operation === 'attachment') {
      if (!allowedModules.includes(ATTACHMENT_PROTOCOL_URI))
        throw new BackgroundDwnError(
          'Authorize attachment access for background analysis.',
          'BACKGROUND_PERMISSION_REQUIRED',
          403,
        );
      const record = await enbox
        .using(AttachmentProtocol)
        .records.read('attachment', { from: enbox.connectedDid, filter: { recordId: op.recordId } });
      if (!record) throw new BackgroundDwnError('Attachment not found.', 'ATTACHMENT_NOT_FOUND', 404);
      const file = await record.value();
      const base = { filename: file.filename ?? 'Attachment', mimeType: file.mimeType, size: file.blob.size };
      if (isTextAttachment(base.mimeType, base.filename)) {
        const rawMax =
          typeof op.rawTextMaxBytes === 'number' && Number.isFinite(op.rawTextMaxBytes) && op.rawTextMaxBytes > 0
            ? Math.min(Math.floor(op.rawTextMaxBytes), MAX_CODE_TEXT_ATTACHMENT_BYTES)
            : undefined;
        const limitBytes = rawMax ?? MAX_ATTACHMENT_TEXT_CHARS * 4;
        const bytes = await file.blob.slice(0, limitBytes).arrayBuffer();
        const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes, {
          stream: file.blob.size > bytes.byteLength,
        });
        const text = rawMax ? decoded : decoded.slice(0, MAX_ATTACHMENT_TEXT_CHARS);
        const truncated = rawMax
          ? file.blob.size > bytes.byteLength
          : file.blob.size > bytes.byteLength || decoded.length > MAX_ATTACHMENT_TEXT_CHARS;
        return {
          attachment: {
            ...base,
            text,
            coverage: truncated
              ? rawMax
                ? `Text prefix (${bytes.byteLength} of ${file.blob.size} bytes).`
                : 'Text prefix only.'
              : 'UTF-8 text extracted from the encrypted original.',
          },
        };
      }
      if (file.blob.size > MAX_ATTACHMENT_ANALYSIS_BYTES)
        return {
          attachment: { ...base, coverage: 'Saved for download; automatic analysis supports originals up to 8 MiB.' },
        };
      return { attachment: { ...base, data: Buffer.from(await file.blob.arrayBuffer()).toString('base64') } };
    }
    if (op.operation === 'write-attachment') {
      if (!allowedModules.includes(ATTACHMENT_PROTOCOL_URI))
        throw new BackgroundDwnError(
          'Authorize attachment access in your wallet.',
          'BACKGROUND_PERMISSION_REQUIRED',
          403,
        );
      if (!op.operationId || op.operationId.length > 240 || typeof op.data !== 'string' || !op.data.length) {
        throw new BackgroundDwnError('Invalid attachment write operation.', 'INVALID_BACKGROUND_WRITE');
      }
      const bytes = Buffer.from(op.data, 'base64');
      if (!bytes.byteLength || bytes.byteLength > MAX_BACKGROUND_ATTACHMENT_BYTES) {
        throw new BackgroundDwnError(
          'The attachment exceeds the background size limit.',
          'INVALID_ATTACHMENT_DATA',
          422,
        );
      }
      const detectedMime =
        sniffImageMimeType(bytes) ?? validateBackgroundTextAttachment(bytes, op.mimeType, op.filename);
      if (!detectedMime) {
        throw new BackgroundDwnError(
          'Only valid PNG, JPEG, WebP, or GIF images or UTF-8 CSV, JSON, Markdown, ICS, or plain text files can be saved.',
          'INVALID_ATTACHMENT_DATA',
          422,
        );
      }
      const bundle = internalWorkspaceBundle(ATTACHMENT_PROTOCOL_URI);
      if (!bundle)
        throw new BackgroundDwnError(
          'Attachment workspace protocol definition is unavailable.',
          'BACKGROUND_MODULE_MISSING',
          409,
        );
      const key = op.operationId;
      const existing = this.inFlight.get(key);
      if (existing) await existing.catch(() => {});
      const promise = this.writeAttachment(enbox, bundle, op, bytes, detectedMime, assertActive);
      this.inFlight.set(key, promise);
      try {
        return await promise;
      } finally {
        if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
      }
    }
    if (op.operation === 'write-file' || op.operation === 'promote-attachment-to-file') {
      if (!allowedModules.includes(FILES_PROTOCOL_URI)) {
        throw new BackgroundDwnError(
          'Authorize Files access in your wallet to store portable files.',
          'BACKGROUND_PERMISSION_REQUIRED',
          403,
        );
      }
      if (!op.operationId || op.operationId.length > 240) {
        throw new BackgroundDwnError('Invalid file write operation.', 'INVALID_BACKGROUND_WRITE');
      }
      const filesBundle =
        (await this.options.resolveBundle(FILES_PROTOCOL_URI, enbox)) ?? findModule(FILES_PROTOCOL_URI)?.bundle;
      if (!filesBundle || filesBundle.definition.module !== FILES_PROTOCOL_URI) {
        throw new BackgroundDwnError('Files module definition is unavailable.', 'BACKGROUND_MODULE_MISSING', 409);
      }
      let name: string;
      let mediaType: string;
      let bytes: Buffer;
      if (op.operation === 'promote-attachment-to-file') {
        if (!allowedModules.includes(ATTACHMENT_PROTOCOL_URI)) {
          throw new BackgroundDwnError(
            'Authorize attachment access to copy this file.',
            'BACKGROUND_PERMISSION_REQUIRED',
            403,
          );
        }
        const record = await enbox
          .using(AttachmentProtocol)
          .records.read('attachment', { from: enbox.connectedDid, filter: { recordId: op.attachmentRecordId } });
        if (!record) throw new BackgroundDwnError('Attachment not found.', 'ATTACHMENT_NOT_FOUND', 404);
        const att = await record.value();
        name = attachmentFilename(op.name || att.filename || 'file');
        mediaType = att.mimeType || 'application/octet-stream';
        bytes = Buffer.from(await att.blob.arrayBuffer());
      } else {
        if (typeof op.data !== 'string' || !op.data.length) {
          throw new BackgroundDwnError('Provide base64 file bytes.', 'INVALID_BACKGROUND_WRITE');
        }
        name = attachmentFilename(op.name);
        mediaType = typeof op.mediaType === 'string' ? op.mediaType.split(';')[0].trim() : '';
        bytes = Buffer.from(op.data, 'base64');
      }
      if (!/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(mediaType)) {
        throw new BackgroundDwnError('Invalid file media type.', 'INVALID_FILE_DATA', 422);
      }
      if (!bytes.byteLength || bytes.byteLength > MAX_BACKGROUND_FILE_BYTES) {
        throw new BackgroundDwnError('File exceeds the background binary size limit.', 'INVALID_FILE_DATA', 422);
      }
      const key = `file:${op.operationId}`;
      const existing = this.inFlight.get(key);
      if (existing) await existing.catch(() => {});
      const promise = this.writePortableFile(
        enbox,
        filesBundle,
        {
          operationId: op.operationId,
          name,
          mediaType,
          bytes,
          description: op.description,
          sourceJobId: op.sourceJobId,
        },
        assertActive,
        allowedModules,
      );
      this.inFlight.set(key, promise);
      try {
        return await promise;
      } finally {
        if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
      }
    }
    if (op.operation === 'read-file') {
      if (!allowedModules.includes(FILES_PROTOCOL_URI)) {
        throw new BackgroundDwnError(
          'Authorize Files access to read stored files.',
          'BACKGROUND_PERMISSION_REQUIRED',
          403,
        );
      }
      if (!op.recordId || op.recordId.length > 256) {
        throw new BackgroundDwnError('Provide a file recordId.', 'INVALID_RECORD_ID', 400);
      }
      return this.readPortableFile(enbox, op.recordId, op.maxBytes ?? MAX_BACKGROUND_FILE_BYTES);
    }
    if (op.operation === 'notebook-read') {
      if (!allowedModules.includes(NOTEBOOK_PROTOCOL_URI)) {
        throw new BackgroundDwnError(
          'Authorize Notebook access to read page text.',
          'BACKGROUND_PERMISSION_REQUIRED',
          403,
        );
      }
      if (
        !op.pageContextId ||
        op.pageContextId.length > 600 ||
        !/^[a-zA-Z0-9]+\/[a-zA-Z0-9]+$/.test(op.pageContextId)
      ) {
        throw new BackgroundDwnError('Provide a valid notebook page contextId.', 'INVALID_PARENT', 400);
      }
      const deltas = await this.readNotebookDeltas(enbox, op.pageContextId);
      const text = hydrateNotebookText(deltas);
      return { notebookPage: { pageContextId: op.pageContextId, text, deltaCount: deltas.length } };
    }
    if (op.operation === 'notebook-write') {
      if (!allowedModules.includes(NOTEBOOK_PROTOCOL_URI)) {
        throw new BackgroundDwnError(
          'Authorize Notebook access to write page text.',
          'BACKGROUND_PERMISSION_REQUIRED',
          403,
        );
      }
      if (
        !op.operationId ||
        op.operationId.length > 240 ||
        typeof op.text !== 'string' ||
        Buffer.byteLength(op.text, 'utf8') > 1_048_576
      ) {
        throw new BackgroundDwnError('Invalid notebook write operation.', 'INVALID_BACKGROUND_WRITE', 400);
      }
      if (
        !op.pageContextId ||
        op.pageContextId.length > 600 ||
        !/^[a-zA-Z0-9]+\/[a-zA-Z0-9]+$/.test(op.pageContextId)
      ) {
        throw new BackgroundDwnError('Provide a valid notebook page contextId.', 'INVALID_PARENT', 400);
      }
      const notebookBundle =
        (await this.options.resolveBundle(NOTEBOOK_PROTOCOL_URI, enbox)) ?? findModule(NOTEBOOK_PROTOCOL_URI)?.bundle;
      if (!notebookBundle || notebookBundle.definition.module !== NOTEBOOK_PROTOCOL_URI) {
        throw new BackgroundDwnError('Notebook module definition is unavailable.', 'BACKGROUND_MODULE_MISSING', 409);
      }
      const key = `notebook:${op.operationId}`;
      const existing = this.inFlight.get(key);
      if (existing) await existing.catch(() => {});
      const promise = this.writeNotebookDelta(enbox, notebookBundle, op, assertActive);
      this.inFlight.set(key, promise);
      try {
        return await promise;
      } finally {
        if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
      }
    }
    if (op.operation === 'session-snapshots') {
      if (!allowedModules.includes(SESSION_PROTOCOL_URI)) {
        throw new BackgroundDwnError(
          'Authorize session access in your wallet to read conversation history.',
          'BACKGROUND_PERMISSION_REQUIRED',
          403,
        );
      }
      const { snapshots } = await readSessionSnapshotsFromEnbox(enbox, op.conversationIds);
      return { sessionSnapshots: snapshots };
    }
    if (!allowedModules.includes(op.module))
      throw new BackgroundDwnError(
        'Authorize background access to this module in your wallet.',
        'BACKGROUND_PERMISSION_REQUIRED',
        403,
      );
    const bundle = await this.options.resolveBundle(op.module, enbox);
    if (!bundle || bundle.definition.module !== op.module)
      throw new BackgroundDwnError('This module definition is not available.', 'BACKGROUND_MODULE_MISSING', 409);
    if (op.operation === 'check-access') {
      const methods = [DwnInterface.RecordsQuery, DwnInterface.RecordsRead];
      if (op.access === 'write') methods.push(DwnInterface.RecordsWrite);
      if (op.access === 'delete') methods.push(DwnInterface.RecordsDelete);
      if (!(await hasCurrentModuleGrants(enbox, op.module, undefined, methods, true))) {
        throw Object.assign(this.remoteError(403), { unsent: true });
      }
      // The selected delegate has current grants. Also require the matching
      // wallet-installed definition before marking a permission request ready.
      await this.importOwnerDefinitions(enbox, bundle, new Set());
      assertActive();
      return { ready: true };
    }
    if (op.operation === 'exists') {
      if (!op.recordId || op.recordId.length > 256)
        throw new BackgroundDwnError('Provide a record ID to verify.', 'INVALID_RECORD_ID', 400);
      const result = await enbox.dwn.records.read({
        from: enbox.connectedDid,
        filter: { recordId: op.recordId, module: op.module, ...(op.path ? { modulePath: op.path } : {}) },
      });
      if (result.status.code === 404) return { exists: false };
      if (result.status.code !== 200) throw this.remoteError(result.status.code);
      return { exists: result.record?.rawMessage?.descriptor?.method === 'Write' };
    }
    if (op.operation === 'read-record') {
      if (!op.recordId || op.recordId.length > 256)
        throw new BackgroundDwnError('Provide a record ID to read.', 'INVALID_RECORD_ID', 400);
      const requestedPath = op.path && op.path !== '*' ? op.path : undefined;
      if (requestedPath && isCrdtDeltaPath(op.module, requestedPath)) {
        throw new BackgroundDwnError(
          'This record path needs a specialized application.',
          'BACKGROUND_PATH_UNSUPPORTED',
          422,
        );
      }
      const result = await enbox.dwn.records.read({
        from: enbox.connectedDid,
        filter: { recordId: op.recordId, module: op.module, ...(requestedPath ? { modulePath: requestedPath } : {}) },
      });
      if (result.status.code === 404) return {};
      if (result.status.code !== 200 || !result.record) throw this.remoteError(result.status.code);
      const record = result.record;
      if (record.rawMessage?.descriptor?.method !== 'Write') return {};
      const resolvedPath = String(record.modulePath ?? requestedPath ?? '');
      if (!resolvedPath || isCrdtDeltaPath(op.module, resolvedPath)) {
        throw new BackgroundDwnError(
          'This record path needs a specialized application.',
          'BACKGROUND_PATH_UNSUPPORTED',
          422,
        );
      }
      const pathDesc = protocolPaths(bundle).find(p => p.path === resolvedPath);
      if (!pathDesc || !pathDesc.supported || pathDesc.role || !pathDesc.dataFormats.includes('application/json')) {
        throw new BackgroundDwnError(
          'This record path needs a specialized application.',
          'BACKGROUND_PATH_UNSUPPORTED',
          422,
        );
      }
      const derivedParent =
        record.contextId && record.parentId ? record.contextId.split('/').slice(0, -1).join('/') : undefined;
      if (
        op.parentContextId &&
        derivedParent !== op.parentContextId &&
        !record.contextId?.startsWith(`${op.parentContextId}/`)
      ) {
        return {};
      }
      let data = await record.data.json();
      if (bundle.storage === 'broker-catalog-v1') {
        if (
          !isRecord(data) ||
          data.schemaVersion !== 1 ||
          data.inputDigest !== digest(bundle.id + '\0' + JSON.stringify(orderBySchema(pathDesc.schema, data.data)))
        ) {
          throw new BackgroundDwnError('A stored record failed integrity validation.', 'INVALID_RECORD_ENVELOPE', 422);
        }
        data = data.data;
      }
      if (!isRecord(data))
        throw new BackgroundDwnError('The stored record is not an object.', 'INVALID_RECORD_DATA', 422);
      return {
        record: {
          id: record.id,
          module: op.module,
          path: resolvedPath,
          data,
          dataCid: record.dataCid!,
          createdAt: record.dateCreated,
          updatedAt: record.timestamp,
          ...(record.contextId
            ? { contextId: record.contextId, ...(derivedParent ? { parentContextId: derivedParent } : {}) }
            : {}),
        },
      };
    }
    const path = protocolPaths(bundle).find(path => path.path === op.path);
    if (
      !path ||
      !path.supported ||
      path.role ||
      !path.dataFormats.includes('application/json') ||
      isCrdtDeltaPath(op.module, op.path)
    )
      throw new BackgroundDwnError(
        'This record path needs a specialized application.',
        'BACKGROUND_PATH_UNSUPPORTED',
        422,
      );
    if (op.operation === 'query') {
      if (path.parentPath && !op.parentContextId)
        throw new BackgroundDwnError('Choose the parent record for this collection.', 'PARENT_REQUIRED', 400);
      const limit = Math.max(1, Math.min(100, Math.floor(op.limit ?? 50)));
      const result = await enbox.dwn.records.query({
        from: enbox.connectedDid,
        filter: {
          module: op.module,
          modulePath: op.path,
          ...(op.parentContextId ? { contextId: op.parentContextId } : {}),
          ...(op.recordId ? { recordId: op.recordId } : {}),
          ...(op.tags ? { tags: op.tags } : {}),
        },
        pagination: { limit, ...(op.cursor ? { cursor: op.cursor as any } : {}) },
      });
      if (result.status.code !== 200) throw this.remoteError(result.status.code);
      const records: BackgroundDataRecord[] = [];
      for (const record of result.records ?? []) {
        let data = await record.data.json();
        if (bundle.storage === 'broker-catalog-v1') {
          if (
            !isRecord(data) ||
            data.schemaVersion !== 1 ||
            data.inputDigest !== digest(bundle.id + '\0' + JSON.stringify(orderBySchema(path.schema, data.data)))
          )
            throw new BackgroundDwnError(
              'A stored record failed integrity validation.',
              'INVALID_RECORD_ENVELOPE',
              422,
            );
          data = data.data;
        }
        if (!isRecord(data))
          throw new BackgroundDwnError('The stored record is not an object.', 'INVALID_RECORD_DATA', 422);
        records.push({
          id: record.id,
          module: op.module,
          path: op.path,
          data,
          dataCid: record.dataCid!,
          createdAt: record.dateCreated,
          updatedAt: record.timestamp,
          ...(record.contextId
            ? {
                contextId: record.contextId,
                ...(record.parentId ? { parentContextId: record.contextId.split('/').slice(0, -1).join('/') } : {}),
              }
            : {}),
        });
      }
      return { records, ...(result.cursor ? { cursor: result.cursor } : {}) };
    }
    if (op.operation === 'delete') {
      if (!op.operationId || op.operationId.length > 240 || !op.recordId || !op.expectedDataCid)
        throw new BackgroundDwnError('Provide the record version to undo.', 'INVALID_BACKGROUND_DELETE');
      const prior = this.inFlight.get(op.operationId);
      if (prior) await prior.catch(() => {});
      const pending = this.remove(enbox, op, assertActive);
      this.inFlight.set(op.operationId, pending);
      try {
        return await pending;
      } finally {
        if (this.inFlight.get(op.operationId) === pending) this.inFlight.delete(op.operationId);
      }
    }
    if (!op.operationId || op.operationId.length > 240 || !isRecord(op.data))
      throw new BackgroundDwnError('Invalid record operation.', 'INVALID_BACKGROUND_WRITE');
    if (op.recordId && !op.expectedDataCid)
      throw new BackgroundDwnError(
        'Updates must name the record version they replace.',
        'BACKGROUND_VERSION_REQUIRED',
        409,
      );
    if (path.immutable && op.recordId)
      throw new BackgroundDwnError('This record is immutable.', 'BACKGROUND_IMMUTABLE', 409);
    if (!path.encrypted)
      throw new BackgroundDwnError(
        'Background capture requires an encrypted record path.',
        'BACKGROUND_PUBLIC_WRITE_REVIEW',
        403,
      );
    if (path.schema) {
      const valid = await validateImportedSchema(path.schema, bundle.schemas, op.data);
      if (!valid.valid)
        throw new BackgroundDwnError(
          'The extracted record does not match its module schema.',
          'BACKGROUND_SCHEMA_INVALID',
          422,
        );
    }
    const key = op.operationId;
    const existing = this.inFlight.get(key);
    // Different payloads with a reused key are checked again after the first
    // operation finishes, never coalesced silently into its result.
    if (existing) await existing.catch(() => {});
    const promise = this.commit(enbox, bundle, op, assertActive, allowedModules);
    this.inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
    }
  }
  private remoteError(status: number): BackgroundDwnError {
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
  forget(recordIds: readonly string[], jobIds: readonly string[]): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of recordIds)
        this.db.prepare('INSERT OR IGNORE INTO background_dwn_forgotten_records(record_id) VALUES(?)').run(id);
      for (const id of jobIds)
        this.db.prepare('INSERT OR IGNORE INTO background_dwn_forgotten_jobs(job_id) VALUES(?)').run(id);
      this.db.exec(
        "UPDATE background_dwn_outbox SET message_json='',encrypted_data=x'',state='forgotten' WHERE record_id IN (SELECT record_id FROM background_dwn_forgotten_records) OR operation_id IN (SELECT operation_id FROM background_dwn_job_operations WHERE job_id IN (SELECT job_id FROM background_dwn_forgotten_jobs));",
      );
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private async remove(
    enbox: Enbox,
    op: Extract<BackgroundDataOperation, { operation: 'delete' }>,
    assertActive: () => void,
  ): Promise<BackgroundDataResult> {
    const { sourceJobId, ...semantic } = op;
    const hash = digest(canonicalJson(semantic));
    if (sourceJobId)
      this.db
        .prepare('INSERT OR IGNORE INTO background_dwn_job_operations(job_id,operation_id) VALUES(?,?)')
        .run(sourceJobId, op.operationId);
    let prepared = this.db.prepare('SELECT * FROM background_dwn_deletes WHERE operation_id=?').get(op.operationId) as
      | { digest: string; message_json: string; committed: number }
      | undefined;
    if (prepared && prepared.digest !== hash)
      throw new BackgroundDwnError(
        'This operation key was already used for different data.',
        'BACKGROUND_OPERATION_CONFLICT',
        409,
      );
    const delegatedGrant = await this.currentWriteGrant(enbox, op.module, op.path, DwnInterface.RecordsDelete);
    if (prepared?.committed) return { deleted: true, recordId: op.recordId };
    const current = await this.readVersion(enbox, op.recordId, op.module, op.path);
    if (current && current.cid !== op.expectedDataCid)
      throw new BackgroundDwnError(
        'This record changed after the captured save. Review its latest version before undoing.',
        'BACKGROUND_RECORD_CONFLICT',
        409,
      );
    if (!prepared) {
      if (!current)
        throw new BackgroundDwnError('The captured record no longer exists.', 'BACKGROUND_RECORD_MISSING', 409);
      assertActive();
      const draft = await enbox.agent.processDwnRequest({
        author: enbox.connectedDid,
        target: enbox.connectedDid,
        granteeDid: enbox.delegateDid,
        messageType: DwnInterface.RecordsDelete,
        store: false,
        messageParams: { recordId: op.recordId, delegatedGrant },
      });
      if (!draft.message) throw this.remoteError(503);
      this.db
        .prepare('INSERT INTO background_dwn_deletes(operation_id,digest,record_id,message_json) VALUES(?,?,?,?)')
        .run(op.operationId, hash, op.recordId, JSON.stringify(draft.message));
      prepared = { digest: hash, message_json: JSON.stringify(draft.message), committed: 0 };
    }
    if (current) {
      assertActive();
      const sent = await enbox.agent.sendDwnRequest({
        author: enbox.connectedDid,
        target: enbox.connectedDid,
        messageType: DwnInterface.RecordsDelete,
        rawMessage: JSON.parse(prepared.message_json) as RecordsDeleteMessage,
      });
      if (![200, 202, 404, 409].includes(sent.reply.status.code)) throw this.remoteError(sent.reply.status.code);
      if (await this.readVersion(enbox, op.recordId, op.module, op.path)) throw this.remoteError(503);
    }
    assertActive();
    this.db.prepare('UPDATE background_dwn_deletes SET committed=1 WHERE operation_id=?').run(op.operationId);
    return { deleted: true, recordId: op.recordId };
  }
  private async readVersion(
    enbox: Enbox,
    recordId: string,
    module: string,
    modulePath: string,
  ): Promise<{ cid: string; descriptor: RecordsWriteMessage['descriptor']; contextId?: string } | undefined> {
    const result = await enbox.dwn.records.read({ from: enbox.connectedDid, filter: { recordId, module, modulePath } });
    if (result.status.code === 404) return undefined;
    if (result.status.code !== 200 || !result.record) throw this.remoteError(result.status.code);
    const message = result.record.rawMessage;
    if (message.descriptor.method !== 'Write') return undefined;
    return { cid: result.record.dataCid!, descriptor: message.descriptor, contextId: result.record.contextId };
  }
  private async currentWriteGrant(
    enbox: Enbox,
    module: string,
    modulePath: string,
    messageType: DwnInterface.RecordsWrite | DwnInterface.RecordsDelete,
  ) {
    // Both refusals here come before the write is built or sent, so it can safely be made on another session.
    const { grant, message } = await enbox.agent.permissions
      .getPermissionForRequest({
        connectedDid: enbox.connectedDid,
        delegateDid: enbox.delegateDid!,
        module,
        modulePath,
        delegate: true,
        messageType,
      })
      .catch(error => {
        if (error instanceof Error && error.name === 'PermissionGrantNotFoundError')
          throw Object.assign(this.remoteError(403), { unsent: true });
        throw error;
      });
    // DWN admission validates a signed message at its historical timestamp.
    // Background execution additionally requires authority NOW, even when a
    // pre-revocation signed message remains valid for historical replication.
    if (
      !(Date.parse(grant.dateGranted) <= Date.now() && Date.now() < Date.parse(grant.dateExpires)) ||
      (await enbox.agent.permissions.isGrantRevoked({
        author: enbox.delegateDid!,
        target: enbox.connectedDid,
        grantRecordId: grant.id,
        remote: true,
      }))
    )
      throw Object.assign(this.remoteError(403), { unsent: true });
    return message;
  }
  /** Admit the SDK-created, signed role-audience controls at the owner's DWN
   * before a dependent ciphertext becomes a replayable outbox item. The seals
   * travel unchanged; only already authorized module/role/context tuples are queried. */
  private async publishAudienceControls(
    enbox: Enbox,
    bundle: ProtocolBundle,
    write: RecordsWriteMessage,
    allowed: readonly string[],
    assertActive: () => void,
  ): Promise<void> {
    const entries = write.encryption?.keyEncryption.filter(key => key.derivationScheme === 'roleAudience') ?? [];
    if (!entries.length) return;
    const definitions = new Map([[bundle.definition.module, bundle.definition]]);
    const load = async (definition: ProtocolBundle['definition']) => {
      for (const uri of Object.values(definition.uses ?? {})) {
        if (definitions.has(uri)) continue;
        const dependency = await this.options.resolveBundle(uri, enbox);
        if (!dependency)
          throw new BackgroundDwnError(
            'A sharing role provider is missing from the directory.',
            'BACKGROUND_MODULE_MISSING',
            409,
          );
        definitions.set(uri, dependency.definition);
        await load(dependency.definition);
      }
    };
    await load(bundle.definition);
    const graph = resolveModuleGraph(bundle.definition, uri => definitions.get(uri), { requireKeyAgreement: false });
    const node = graph.nodesByDeclaredPath.get(write.descriptor.modulePath!);
    for (const key of entries) {
      const role = node?.actions.find(
        action =>
          action.rule.can.includes('read') &&
          action.resolvedRole?.owningModuleUri === key.module &&
          action.resolvedRole.owningModulePath === key.rolePath,
      )?.resolvedRole;
      const contextId = role && getRoleAudienceContextId(role, write.contextId);
      if (contextId === undefined || !allowed.includes(key.module))
        throw new BackgroundDwnError(
          'Grant the role provider access required for encrypted capture.',
          'BACKGROUND_PERMISSION_REQUIRED',
          403,
        );
      const filter = {
        module: key.module,
        modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH,
        tags: { module: key.module, rolePath: key.rolePath, contextId, keyId: key.keyId },
      };
      const remote = () => enbox.dwn.records.query({ from: enbox.connectedDid, filter });
      const existing = await remote();
      if (existing.status.code !== 200) throw this.remoteError(existing.status.code);
      if (existing.records.length) continue;
      const local = await enbox.dwn.records.query({ filter });
      if (local.status.code !== 200) throw this.remoteError(local.status.code);
      const control = local.records[0];
      if (!control || control.rawMessage.descriptor.method !== 'Write')
        throw new BackgroundDwnError(
          'The required audience seal is unavailable. Reopen the sharing context with its owner.',
          'AUDIENCE_PROVISIONING_REQUIRED',
          409,
        );
      await this.currentWriteGrant(enbox, key.module, ENCRYPTION_CONTROL_AUDIENCE_PATH, DwnInterface.RecordsWrite);
      assertActive();
      const sent = await enbox.agent.sendDwnRequest({
        author: enbox.connectedDid,
        target: enbox.connectedDid,
        messageType: DwnInterface.RecordsWrite,
        rawMessage: control.rawMessage as RecordsWriteMessage,
        dataStream: await control.data.blob(),
      });
      if (![202, 409].includes(sent.reply.status.code)) throw this.remoteError(sent.reply.status.code);
      const verified = await remote();
      if (
        verified.status.code !== 200 ||
        !verified.records.some(row => row.id === control.id && row.dataCid === control.dataCid)
      )
        throw this.remoteError(503);
    }
  }
  private async commit(
    enbox: Enbox,
    bundle: ProtocolBundle,
    op: Extract<BackgroundDataOperation, { operation: 'commit' }>,
    assertActive: () => void,
    allowedModules: readonly string[],
  ): Promise<BackgroundDataResult> {
    const { sourceJobId, ...semantic } = op;
    const hash = digest(canonicalJson(semantic));
    if (sourceJobId)
      this.db
        .prepare('INSERT OR IGNORE INTO background_dwn_job_operations(job_id,operation_id) VALUES(?,?)')
        .run(sourceJobId, op.operationId);
    let prepared = this.db.prepare('SELECT * FROM background_dwn_outbox WHERE operation_id=?').get(op.operationId) as
      | PreparedWrite
      | undefined;
    if (prepared?.state === 'forgotten')
      throw new BackgroundDwnError('This source was forgotten.', 'SOURCE_FORGOTTEN', 410);
    if (prepared && prepared.digest !== hash)
      throw new BackgroundDwnError(
        'This operation key was already used for different data.',
        'BACKGROUND_OPERATION_CONFLICT',
        409,
      );
    const path = protocolPaths(bundle).find(path => path.path === op.path)!;
    // A current DWN permission is mandatory even when replaying a prepared write.
    const delegatedGrant = await this.currentWriteGrant(enbox, op.module, op.path, DwnInterface.RecordsWrite);
    const preparedDelegate = prepared ? preparedMessageDelegateDid(prepared) : undefined;
    if (
      prepared &&
      prepared.state === 'prepared' &&
      preparedDelegate &&
      enbox.delegateDid &&
      preparedDelegate !== enbox.delegateDid
    ) {
      const observedBefore = await this.readVersion(enbox, prepared.record_id, op.module, op.path);
      if (observedBefore?.cid === prepared.data_cid) {
        assertActive();
        this.db
          .prepare("UPDATE background_dwn_outbox SET state='committed',committed_at=? WHERE operation_id=?")
          .run(new Date().toISOString(), op.operationId);
        return { committed: true, recordId: prepared.record_id, dataCid: prepared.data_cid };
      }
      this.db
        .prepare("DELETE FROM background_dwn_outbox WHERE operation_id=? AND state='prepared'")
        .run(op.operationId);
      prepared = undefined;
    }
    let justPrepared = false;
    let knownPrevious: Awaited<ReturnType<BackgroundDwnStore['readVersion']>> | undefined;
    if (!prepared) {
      await this.importOwnerDefinitions(enbox, bundle, new Set());
      const previous = op.recordId ? await this.readVersion(enbox, op.recordId, op.module, op.path) : undefined;
      if (
        op.recordId &&
        (!previous ||
          previous.cid !== op.expectedDataCid ||
          previous.descriptor.module !== op.module ||
          previous.descriptor.modulePath !== op.path)
      )
        throw new BackgroundDwnError(
          'This record changed. Review the latest version before updating it.',
          'BACKGROUND_RECORD_CONFLICT',
          409,
        );
      knownPrevious = previous;
      const inner = orderBySchema(path.schema, op.data);
      const data =
        bundle.storage === 'broker-catalog-v1'
          ? {
              schemaVersion: 1,
              importId: digest(op.operationId).slice(0, 32),
              inputDigest: digest(bundle.id + '\0' + JSON.stringify(inner)),
              data: inner,
            }
          : op.data;
      const parentContextId =
        op.parentContextId ??
        (previous?.descriptor.parentId ? previous.contextId?.split('/').slice(0, -1).join('/') : undefined);
      assertActive();
      // store:false constructs and encrypts only. Its synthetic 202 is NEVER
      // interpreted as durable persistence; only the later remote send/read is.
      const draft = await enbox.agent.processDwnRequest({
        author: enbox.connectedDid,
        target: enbox.connectedDid,
        granteeDid: enbox.delegateDid,
        messageType: DwnInterface.RecordsWrite,
        store: false,
        messageParams: {
          module: op.module,
          modulePath: op.path,
          schema: path.schemaUri,
          dataFormat: 'application/json',
          delegatedGrant,
          ...(op.recordId ? { recordId: op.recordId } : {}),
          ...(previous
            ? { dateCreated: previous.descriptor.dateCreated, recipient: previous.descriptor.recipient }
            : {}),
          ...(parentContextId ? { parentContextId } : {}),
          ...(op.tags ? { tags: op.tags } : previous?.descriptor.tags ? { tags: previous.descriptor.tags } : {}),
        },
        dataStream: new Blob([JSON.stringify(data)], { type: 'application/json' }),
      });
      if (!draft.message?.encryption || !(draft.data instanceof Blob))
        throw new BackgroundDwnError(
          'The delegate could not prepare an encrypted write.',
          'BACKGROUND_ENCRYPTION_REQUIRED',
          403,
        );
      await this.publishAudienceControls(enbox, bundle, draft.message, allowedModules, assertActive);
      const encrypted = Buffer.from(await draft.data.arrayBuffer());
      const recordId = draft.message.recordId;
      const cid = draft.message.descriptor.dataCid;
      assertActive();
      this.db
        .prepare(
          "INSERT INTO background_dwn_outbox(operation_id,digest,record_id,data_cid,message_json,encrypted_data,state,expected_data_cid,created_at,delegate_did) VALUES(?,?,?,?,?,?,'prepared',?,?,?)",
        )
        .run(
          op.operationId,
          hash,
          recordId,
          cid,
          JSON.stringify(draft.message),
          encrypted,
          op.expectedDataCid ?? null,
          new Date().toISOString(),
          enbox.delegateDid ?? null,
        );
      prepared = this.db
        .prepare('SELECT * FROM background_dwn_outbox WHERE operation_id=?')
        .get(op.operationId) as unknown as PreparedWrite;
      justPrepared = true;
    }
    if (prepared.state === 'committed')
      return { committed: true, recordId: prepared.record_id, dataCid: prepared.data_cid };
    // For fresh writes prepared in this call, new records cannot exist remotely yet
    // and updates already checked `knownPrevious` above; outbox replays still probe remote state.
    const observed = justPrepared
      ? knownPrevious
      : await this.readVersion(enbox, prepared.record_id, op.module, op.path);
    if (observed?.cid !== prepared.data_cid) {
      if (observed && observed.cid !== prepared.expected_data_cid)
        throw new BackgroundDwnError(
          'The record changed while this write was pending.',
          'BACKGROUND_RECORD_CONFLICT',
          409,
        );
      assertActive();
      let sent: Awaited<ReturnType<typeof enbox.agent.sendDwnRequest>>;
      try {
        sent = await enbox.agent.sendDwnRequest({
          // The outbox message already contains its delegate signature and grant.
          // Requesting another grantee signature would change the prepared write.
          author: enbox.connectedDid,
          target: enbox.connectedDid,
          messageType: DwnInterface.RecordsWrite,
          rawMessage: JSON.parse(prepared.message_json) as RecordsWriteMessage,
          dataStream: new Blob([new Uint8Array(prepared.encrypted_data)]),
        });
      } catch (err) {
        const errStatus = (err as { status?: number })?.status;
        if (errStatus === 413 || errStatus === 507 || errStatus === 402) throw this.remoteError(errStatus);
        throw err;
      }
      if (sent.reply.status.code === 401 || sent.reply.status.code === 403) {
        this.importedDefinitions.delete(enbox);
        const verifiedOnRefusal = await this.readVersion(enbox, prepared.record_id, op.module, op.path).catch(
          () => undefined,
        );
        if (verifiedOnRefusal?.cid === prepared.data_cid) {
          assertActive();
          this.db
            .prepare("UPDATE background_dwn_outbox SET state='committed',committed_at=? WHERE operation_id=?")
            .run(new Date().toISOString(), op.operationId);
          return { committed: true, recordId: prepared.record_id, dataCid: prepared.data_cid };
        }
        this.db
          .prepare("DELETE FROM background_dwn_outbox WHERE operation_id=? AND state='prepared'")
          .run(op.operationId);
        throw Object.assign(this.remoteError(sent.reply.status.code), { unsent: true });
      }
      if (![200, 202, 409].includes(sent.reply.status.code)) throw this.remoteError(sent.reply.status.code);
      if (sent.reply.status.code !== 202) {
        if (sent.reply.status.code === 409) this.importedDefinitions.delete(enbox);
        const verified = await this.readVersion(enbox, prepared.record_id, op.module, op.path);
        if (verified?.cid !== prepared.data_cid) throw this.remoteError(503);
      }
    }
    assertActive();
    this.db
      .prepare("UPDATE background_dwn_outbox SET state='committed',committed_at=? WHERE operation_id=?")
      .run(new Date().toISOString(), op.operationId);
    return { committed: true, recordId: prepared.record_id, dataCid: prepared.data_cid };
  }
  private async writeAttachment(
    enbox: Enbox,
    bundle: ProtocolBundle,
    op: Extract<BackgroundDataOperation, { operation: 'write-attachment' }>,
    bytes: Buffer,
    detectedMime: string,
    assertActive: () => void,
  ): Promise<BackgroundDataResult> {
    const { sourceJobId, ...semantic } = op;
    const hash = digest(canonicalJson(semantic));
    if (sourceJobId)
      this.db
        .prepare('INSERT OR IGNORE INTO background_dwn_job_operations(job_id,operation_id) VALUES(?,?)')
        .run(sourceJobId, op.operationId);
    let prepared = this.db.prepare('SELECT * FROM background_dwn_outbox WHERE operation_id=?').get(op.operationId) as
      | PreparedWrite
      | undefined;
    if (prepared?.state === 'forgotten')
      throw new BackgroundDwnError('This source was forgotten.', 'SOURCE_FORGOTTEN', 410);
    if (prepared && prepared.digest !== hash)
      throw new BackgroundDwnError(
        'This operation key was already used for different data.',
        'BACKGROUND_OPERATION_CONFLICT',
        409,
      );
    const delegatedGrant = await this.currentWriteGrant(
      enbox,
      ATTACHMENT_PROTOCOL_URI,
      'attachment',
      DwnInterface.RecordsWrite,
    );
    const filename = attachmentFilename(op.filename);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const makeRef = (recordId: string, dataCid: string) => ({
      recordId,
      dataCid,
      filename,
      mimeType: detectedMime,
      size: bytes.byteLength,
      sha256,
    });
    const preparedDelegate = prepared ? preparedMessageDelegateDid(prepared) : undefined;
    if (
      prepared &&
      prepared.state === 'prepared' &&
      preparedDelegate &&
      enbox.delegateDid &&
      preparedDelegate !== enbox.delegateDid
    ) {
      const observedBefore = await this.readVersion(enbox, prepared.record_id, ATTACHMENT_PROTOCOL_URI, 'attachment');
      if (observedBefore?.cid === prepared.data_cid) {
        assertActive();
        this.db
          .prepare("UPDATE background_dwn_outbox SET state='committed',committed_at=? WHERE operation_id=?")
          .run(new Date().toISOString(), op.operationId);
        return {
          committed: true,
          recordId: prepared.record_id,
          dataCid: prepared.data_cid,
          attachmentRef: makeRef(prepared.record_id, prepared.data_cid),
        };
      }
      this.db
        .prepare("DELETE FROM background_dwn_outbox WHERE operation_id=? AND state='prepared'")
        .run(op.operationId);
      prepared = undefined;
    }
    if (!prepared) {
      await this.importOwnerDefinitions(enbox, bundle, new Set());
      const uploadId =
        typeof op.uploadId === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(op.uploadId)
          ? op.uploadId
          : `bg-${digest(op.operationId).slice(0, 32)}`;
      const encoded = await attachmentCodec.encode({
        filename,
        mimeType: detectedMime,
        blob: new Blob([new Uint8Array(bytes)], { type: detectedMime }),
      });
      assertActive();
      const draft = await enbox.agent.processDwnRequest({
        author: enbox.connectedDid,
        target: enbox.connectedDid,
        granteeDid: enbox.delegateDid,
        messageType: DwnInterface.RecordsWrite,
        store: false,
        messageParams: {
          module: ATTACHMENT_PROTOCOL_URI,
          modulePath: 'attachment',
          schema: bundle.definition.types.attachment?.schema,
          dataFormat: encoded.dataFormat,
          delegatedGrant,
          tags: { uploadId },
        },
        dataStream: encoded.data,
      });
      if (!draft.message?.encryption || !(draft.data instanceof Blob)) {
        throw new BackgroundDwnError(
          'The delegate could not prepare an encrypted attachment write.',
          'BACKGROUND_ENCRYPTION_REQUIRED',
          403,
        );
      }
      const encrypted = Buffer.from(await draft.data.arrayBuffer());
      const recordId = draft.message.recordId;
      const cid = draft.message.descriptor.dataCid;
      assertActive();
      this.db
        .prepare(
          "INSERT INTO background_dwn_outbox(operation_id,digest,record_id,data_cid,message_json,encrypted_data,state,expected_data_cid,created_at,delegate_did) VALUES(?,?,?,?,?,?,'prepared',?,?,?)",
        )
        .run(
          op.operationId,
          hash,
          recordId,
          cid,
          JSON.stringify(draft.message),
          encrypted,
          null,
          new Date().toISOString(),
          enbox.delegateDid ?? null,
        );
      prepared = this.db
        .prepare('SELECT * FROM background_dwn_outbox WHERE operation_id=?')
        .get(op.operationId) as unknown as PreparedWrite;
    }
    if (prepared.state === 'committed') {
      return {
        committed: true,
        recordId: prepared.record_id,
        dataCid: prepared.data_cid,
        attachmentRef: makeRef(prepared.record_id, prepared.data_cid),
      };
    }
    const observed = await this.readVersion(enbox, prepared.record_id, ATTACHMENT_PROTOCOL_URI, 'attachment');
    if (observed?.cid !== prepared.data_cid) {
      if (observed)
        throw new BackgroundDwnError(
          'The attachment record already exists with different content.',
          'BACKGROUND_RECORD_CONFLICT',
          409,
        );
      assertActive();
      let sent: Awaited<ReturnType<typeof enbox.agent.sendDwnRequest>>;
      try {
        sent = await enbox.agent.sendDwnRequest({
          author: enbox.connectedDid,
          target: enbox.connectedDid,
          messageType: DwnInterface.RecordsWrite,
          rawMessage: JSON.parse(prepared.message_json) as RecordsWriteMessage,
          dataStream: new Blob([new Uint8Array(prepared.encrypted_data)]),
        });
      } catch (err) {
        const errStatus = (err as { status?: number })?.status;
        if (errStatus === 413 || errStatus === 507 || errStatus === 402) throw this.remoteError(errStatus);
        throw err;
      }
      if (sent.reply.status.code === 401 || sent.reply.status.code === 403) {
        const verifiedOnRefusal = await this.readVersion(
          enbox,
          prepared.record_id,
          ATTACHMENT_PROTOCOL_URI,
          'attachment',
        ).catch(() => undefined);
        if (verifiedOnRefusal?.cid === prepared.data_cid) {
          assertActive();
          this.db
            .prepare("UPDATE background_dwn_outbox SET state='committed',committed_at=? WHERE operation_id=?")
            .run(new Date().toISOString(), op.operationId);
          return {
            committed: true,
            recordId: prepared.record_id,
            dataCid: prepared.data_cid,
            attachmentRef: makeRef(prepared.record_id, prepared.data_cid),
          };
        }
        this.db
          .prepare("DELETE FROM background_dwn_outbox WHERE operation_id=? AND state='prepared'")
          .run(op.operationId);
        throw Object.assign(this.remoteError(sent.reply.status.code), { unsent: true });
      }
      if (![200, 202, 409].includes(sent.reply.status.code)) throw this.remoteError(sent.reply.status.code);
      const verified = await this.readVersion(enbox, prepared.record_id, ATTACHMENT_PROTOCOL_URI, 'attachment');
      if (verified?.cid !== prepared.data_cid) throw this.remoteError(503);
    }
    assertActive();
    this.db
      .prepare("UPDATE background_dwn_outbox SET state='committed',committed_at=? WHERE operation_id=?")
      .run(new Date().toISOString(), op.operationId);
    return {
      committed: true,
      recordId: prepared.record_id,
      dataCid: prepared.data_cid,
      attachmentRef: makeRef(prepared.record_id, prepared.data_cid),
    };
  }

  /**
   * Verified encrypted binary write helper shared by `files/v1` (`file/content`) and
   * `notebook/v1` (`notebook/page/delta`), backed by the SQLite outbox for idempotent retries.
   */
  async writeBinaryRecord(
    enbox: Enbox,
    bundle: ProtocolBundle,
    input: {
      module: string;
      path: string;
      operationId: string;
      bytes: Buffer;
      dataFormat: string;
      parentContextId?: string;
      messageTimestamp?: string;
      sourceJobId?: string;
    },
    assertActive: () => void,
  ): Promise<{ recordId: string; dataCid: string }> {
    const hash = digest(
      canonicalJson({
        module: input.module,
        path: input.path,
        parentContextId: input.parentContextId ?? null,
        dataFormat: input.dataFormat,
        sha256: createHash('sha256').update(input.bytes).digest('hex'),
      }),
    );
    if (input.sourceJobId) {
      this.db
        .prepare('INSERT OR IGNORE INTO background_dwn_job_operations(job_id,operation_id) VALUES(?,?)')
        .run(input.sourceJobId, input.operationId);
    }
    let prepared = this.db.prepare('SELECT * FROM background_dwn_outbox WHERE operation_id=?').get(input.operationId) as
      | PreparedWrite
      | undefined;
    if (prepared?.state === 'forgotten')
      throw new BackgroundDwnError('This source was forgotten.', 'SOURCE_FORGOTTEN', 410);
    if (prepared && prepared.digest !== hash)
      throw new BackgroundDwnError(
        'This operation key was already used for different binary data.',
        'BACKGROUND_OPERATION_CONFLICT',
        409,
      );
    const delegatedGrant = await this.currentWriteGrant(enbox, input.module, input.path, DwnInterface.RecordsWrite);
    const preparedDelegate = prepared ? preparedMessageDelegateDid(prepared) : undefined;
    if (
      prepared &&
      prepared.state === 'prepared' &&
      preparedDelegate &&
      enbox.delegateDid &&
      preparedDelegate !== enbox.delegateDid
    ) {
      const observedBefore = await this.readVersion(enbox, prepared.record_id, input.module, input.path);
      if (observedBefore?.cid === prepared.data_cid) {
        assertActive();
        this.db
          .prepare("UPDATE background_dwn_outbox SET state='committed',committed_at=? WHERE operation_id=?")
          .run(new Date().toISOString(), input.operationId);
        return { recordId: prepared.record_id, dataCid: prepared.data_cid };
      }
      this.db
        .prepare("DELETE FROM background_dwn_outbox WHERE operation_id=? AND state='prepared'")
        .run(input.operationId);
      prepared = undefined;
    }
    if (!prepared) {
      await this.importOwnerDefinitions(enbox, bundle, new Set());
      assertActive();
      const draft = await enbox.agent.processDwnRequest({
        author: enbox.connectedDid,
        target: enbox.connectedDid,
        granteeDid: enbox.delegateDid,
        messageType: DwnInterface.RecordsWrite,
        store: false,
        messageParams: {
          module: input.module,
          modulePath: input.path,
          dataFormat: input.dataFormat,
          delegatedGrant,
          ...(input.parentContextId ? { parentContextId: input.parentContextId } : {}),
          ...(input.messageTimestamp
            ? { messageTimestamp: input.messageTimestamp, dateCreated: input.messageTimestamp }
            : {}),
        },
        dataStream: new Blob([new Uint8Array(input.bytes)], { type: input.dataFormat }),
      });
      if (!draft.message?.encryption || !(draft.data instanceof Blob)) {
        throw new BackgroundDwnError(
          'The delegate could not prepare an encrypted binary write.',
          'BACKGROUND_ENCRYPTION_REQUIRED',
          403,
        );
      }
      const encrypted = Buffer.from(await draft.data.arrayBuffer());
      const recordId = draft.message.recordId;
      const cid = draft.message.descriptor.dataCid;
      assertActive();
      this.db
        .prepare(
          "INSERT INTO background_dwn_outbox(operation_id,digest,record_id,data_cid,message_json,encrypted_data,state,expected_data_cid,created_at,delegate_did) VALUES(?,?,?,?,?,?,'prepared',?,?,?)",
        )
        .run(
          input.operationId,
          hash,
          recordId,
          cid,
          JSON.stringify(draft.message),
          encrypted,
          null,
          new Date().toISOString(),
          enbox.delegateDid ?? null,
        );
      prepared = this.db
        .prepare('SELECT * FROM background_dwn_outbox WHERE operation_id=?')
        .get(input.operationId) as unknown as PreparedWrite;
    }
    if (prepared.state === 'committed') {
      return { recordId: prepared.record_id, dataCid: prepared.data_cid };
    }
    const observed = await this.readVersion(enbox, prepared.record_id, input.module, input.path);
    if (observed?.cid !== prepared.data_cid) {
      if (observed)
        throw new BackgroundDwnError(
          'The binary record already exists with different content.',
          'BACKGROUND_RECORD_CONFLICT',
          409,
        );
      assertActive();
      let sent: Awaited<ReturnType<typeof enbox.agent.sendDwnRequest>>;
      try {
        sent = await enbox.agent.sendDwnRequest({
          author: enbox.connectedDid,
          target: enbox.connectedDid,
          messageType: DwnInterface.RecordsWrite,
          rawMessage: JSON.parse(prepared.message_json) as RecordsWriteMessage,
          dataStream: new Blob([new Uint8Array(prepared.encrypted_data)]),
        });
      } catch (err) {
        const errStatus = (err as { status?: number })?.status;
        if (errStatus === 413 || errStatus === 507 || errStatus === 402) throw this.remoteError(errStatus);
        throw err;
      }
      if (sent.reply.status.code === 401 || sent.reply.status.code === 403) {
        const verifiedOnRefusal = await this.readVersion(enbox, prepared.record_id, input.module, input.path).catch(
          () => undefined,
        );
        if (verifiedOnRefusal?.cid === prepared.data_cid) {
          assertActive();
          this.db
            .prepare("UPDATE background_dwn_outbox SET state='committed',committed_at=? WHERE operation_id=?")
            .run(new Date().toISOString(), input.operationId);
          return { recordId: prepared.record_id, dataCid: prepared.data_cid };
        }
        this.db
          .prepare("DELETE FROM background_dwn_outbox WHERE operation_id=? AND state='prepared'")
          .run(input.operationId);
        throw Object.assign(this.remoteError(sent.reply.status.code), { unsent: true });
      }
      if (![200, 202, 409].includes(sent.reply.status.code)) {
        const detail = sent.reply.status as { detail?: string; info?: Record<string, unknown> };
        const err = this.remoteError(sent.reply.status.code);
        (err as { dwnReply?: unknown }).dwnReply = detail;
        throw err;
      }
      const verified = await this.readVersion(enbox, prepared.record_id, input.module, input.path);
      if (verified?.cid !== prepared.data_cid) throw this.remoteError(503);
    }
    assertActive();
    this.db
      .prepare("UPDATE background_dwn_outbox SET state='committed',committed_at=? WHERE operation_id=?")
      .run(new Date().toISOString(), input.operationId);
    return { recordId: prepared.record_id, dataCid: prepared.data_cid };
  }

  private async writePortableFile(
    enbox: Enbox,
    bundle: ProtocolBundle,
    input: {
      operationId: string;
      name: string;
      mediaType: string;
      bytes: Buffer;
      description?: string;
      sourceJobId?: string;
    },
    assertActive: () => void,
    allowedModules: readonly string[],
  ): Promise<BackgroundDataResult> {
    const sha256 = createHash('sha256').update(input.bytes).digest('hex');
    const description =
      typeof input.description === 'string' && input.description.trim()
        ? input.description.trim().slice(0, 1000)
        : undefined;
    const baseFileData: Record<string, unknown> = {
      name: input.name,
      mediaType: input.mediaType,
      byteLength: input.bytes.byteLength,
      sha256,
      ...(description ? { description } : {}),
    };
    // 1. Create the encrypted `file` metadata record.
    const createdFile = await this.commit(
      enbox,
      bundle,
      {
        operation: 'commit',
        module: FILES_PROTOCOL_URI,
        path: 'file',
        operationId: `${input.operationId}:file`,
        data: baseFileData,
        ...(input.sourceJobId ? { sourceJobId: input.sourceJobId } : {}),
      },
      assertActive,
      allowedModules,
    );
    const fileRecordId = createdFile.recordId!;
    const fileDataCid = createdFile.dataCid!;
    // 2. Write the immutable encrypted `file/content` binary bytes underneath `file`.
    const writtenContent = await this.writeBinaryRecord(
      enbox,
      bundle,
      {
        module: FILES_PROTOCOL_URI,
        path: 'file/content',
        operationId: `${input.operationId}:content`,
        parentContextId: fileRecordId,
        bytes: input.bytes,
        dataFormat: 'application/octet-stream',
        ...(input.sourceJobId ? { sourceJobId: input.sourceJobId } : {}),
      },
      assertActive,
    );
    // 3. Link `currentContent` on the `file` metadata record.
    const linked = await this.commit(
      enbox,
      bundle,
      {
        operation: 'commit',
        module: FILES_PROTOCOL_URI,
        path: 'file',
        operationId: `${input.operationId}:link`,
        recordId: fileRecordId,
        expectedDataCid: fileDataCid,
        data: {
          ...baseFileData,
          currentContent: {
            recordId: writtenContent.recordId,
            moduleUri: FILES_PROTOCOL_URI,
            modulePath: 'file/content',
            contextId: `${fileRecordId}/${writtenContent.recordId}`,
          },
        },
        ...(input.sourceJobId ? { sourceJobId: input.sourceJobId } : {}),
      },
      assertActive,
      allowedModules,
    );
    const fileRef: PortableFileRef = {
      recordId: fileRecordId,
      contentRecordId: writtenContent.recordId,
      moduleUri: FILES_PROTOCOL_URI,
      modulePath: 'file',
      contextId: fileRecordId,
      name: input.name,
      mediaType: input.mediaType,
      byteLength: input.bytes.byteLength,
      sha256,
    };
    return { committed: true, recordId: fileRecordId, dataCid: linked.dataCid, fileRef };
  }

  private async readPortableFile(enbox: Enbox, recordId: string, maxBytes: number): Promise<BackgroundDataResult> {
    const fileRead = await enbox.dwn.records.read({
      from: enbox.connectedDid,
      filter: { recordId, module: FILES_PROTOCOL_URI, modulePath: 'file' },
    });
    if (fileRead.status.code === 404 || !fileRead.record) {
      throw new BackgroundDwnError('File not found.', 'FILE_NOT_FOUND', 404);
    }
    if (fileRead.status.code !== 200) throw this.remoteError(fileRead.status.code);
    const meta = await fileRead.record.data.json();
    if (!isRecord(meta) || typeof meta.name !== 'string' || typeof meta.mediaType !== 'string') {
      throw new BackgroundDwnError('Stored file metadata is invalid.', 'INVALID_RECORD_DATA', 422);
    }
    let contentRecordId =
      isRecord(meta.currentContent) && typeof meta.currentContent.recordId === 'string'
        ? meta.currentContent.recordId
        : undefined;
    if (!contentRecordId) {
      const children = await enbox.dwn.records.query({
        from: enbox.connectedDid,
        filter: {
          module: FILES_PROTOCOL_URI,
          modulePath: 'file/content',
          contextId: fileRead.record.contextId ?? recordId,
        },
        pagination: { limit: 1 },
      });
      contentRecordId = children.records?.[0]?.id;
    }
    let dataBase64: string | undefined;
    let byteLength = typeof meta.byteLength === 'number' ? meta.byteLength : 0;
    if (contentRecordId) {
      const contentRead = await enbox.dwn.records.read({
        from: enbox.connectedDid,
        filter: { recordId: contentRecordId, module: FILES_PROTOCOL_URI, modulePath: 'file/content' },
      });
      if (contentRead.status.code === 200 && contentRead.record) {
        const blob = await contentRead.record.data.blob();
        byteLength = blob.size;
        if (blob.size <= maxBytes) {
          dataBase64 = Buffer.from(await blob.arrayBuffer()).toString('base64');
        }
      }
    }
    return {
      file: {
        recordId,
        ...(contentRecordId ? { contentRecordId } : {}),
        name: meta.name,
        mediaType: meta.mediaType,
        byteLength,
        ...(typeof meta.sha256 === 'string' ? { sha256: meta.sha256 } : {}),
        ...(dataBase64 !== undefined ? { data: dataBase64 } : {}),
      },
    };
  }

  private async readNotebookDeltas(enbox: Enbox, pageContextId: string): Promise<NotebookDeltaRecord[]> {
    const deltas: NotebookDeltaRecord[] = [];
    let cursor: unknown;
    for (let page = 0; page < 10; page++) {
      const result = await enbox.dwn.records.query({
        from: enbox.connectedDid,
        filter: { module: NOTEBOOK_PROTOCOL_URI, modulePath: 'notebook/page/delta', contextId: pageContextId },
        pagination: { limit: 100, ...(cursor ? { cursor: cursor as any } : {}) },
      });
      if (result.status.code !== 200) throw this.remoteError(result.status.code);
      for (const record of result.records ?? []) {
        const blob = await record.data.blob();
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const descriptor = record.rawMessage?.descriptor as { squash?: boolean; messageTimestamp?: string } | undefined;
        deltas.push({
          recordId: record.id,
          bytes,
          snapshot: descriptor?.squash === true,
          ...(typeof descriptor?.messageTimestamp === 'string'
            ? { messageTimestamp: descriptor.messageTimestamp }
            : {}),
        });
      }
      if (!result.cursor || !result.records?.length) break;
      cursor = result.cursor;
    }
    return deltas;
  }

  private async writeNotebookDelta(
    enbox: Enbox,
    bundle: ProtocolBundle,
    op: Extract<BackgroundDataOperation, { operation: 'notebook-write' }>,
    assertActive: () => void,
  ): Promise<BackgroundDataResult> {
    const existingDeltas = await this.readNotebookDeltas(enbox, op.pageContextId);
    const planned = planNotebookEdit(existingDeltas, { mode: op.mode, text: op.text });
    try {
      if (!planned.delta || !planned.delta.byteLength) {
        return {
          committed: true,
          notebookPage: { pageContextId: op.pageContextId, text: planned.text, deltaCount: existingDeltas.length },
        };
      }
      try {
        const written = await this.writeBinaryRecord(
          enbox,
          bundle,
          {
            module: NOTEBOOK_PROTOCOL_URI,
            path: 'notebook/page/delta',
            operationId: op.operationId,
            parentContextId: op.pageContextId,
            bytes: Buffer.from(planned.delta),
            dataFormat: 'application/octet-stream',
            ...(op.sourceJobId ? { sourceJobId: op.sourceJobId } : {}),
          },
          assertActive,
        );
        return {
          committed: true,
          recordId: written.recordId,
          dataCid: written.dataCid,
          notebookPage: {
            pageContextId: op.pageContextId,
            text: planned.text,
            deltaCount: existingDeltas.length + 1,
            deltaRecordId: written.recordId,
          },
        };
      } catch (error) {
        const dwnReply = (
          error as { dwnReply?: { code?: number; errorCode?: string; info?: { squashFloorTimestamp?: string } } }
        )?.dwnReply;
        if (
          dwnReply &&
          classifyNotebookWriteResult({
            code: dwnReply.code ?? 409,
            errorCode: dwnReply.errorCode,
            info: dwnReply.info,
          }) === 'backstop'
        ) {
          const floor = notebookSquashFloorTimestamp({
            code: dwnReply.code ?? 409,
            errorCode: dwnReply.errorCode,
            info: dwnReply.info,
          });
          const republish = planned.republish(floor);
          if (republish && republish.delta.byteLength) {
            const written = await this.writeBinaryRecord(
              enbox,
              bundle,
              {
                module: NOTEBOOK_PROTOCOL_URI,
                path: 'notebook/page/delta',
                operationId: `${op.operationId}:repub`,
                parentContextId: op.pageContextId,
                bytes: Buffer.from(republish.delta),
                dataFormat: 'application/octet-stream',
                ...(republish.messageTimestamp ? { messageTimestamp: republish.messageTimestamp } : {}),
                ...(op.sourceJobId ? { sourceJobId: op.sourceJobId } : {}),
              },
              assertActive,
            );
            return {
              committed: true,
              recordId: written.recordId,
              dataCid: written.dataCid,
              notebookPage: {
                pageContextId: op.pageContextId,
                text: planned.text,
                deltaCount: existingDeltas.length + 1,
                deltaRecordId: written.recordId,
              },
            };
          }
        }
        throw error;
      }
    } finally {
      planned.destroy();
    }
  }
  private async importOwnerDefinitions(enbox: Enbox, bundle: ProtocolBundle, visited: Set<string>): Promise<void> {
    const module = bundle.definition.module;
    if (visited.has(module)) return;
    if (visited.size >= 32)
      throw new BackgroundDwnError('The module has too many dependencies.', 'BACKGROUND_MODULE_DEPENDENCIES', 422);
    visited.add(module);
    const cacheKey = `${module}:${digest(canonicalJson(bundle.definition))}`;
    let importedForSession = this.importedDefinitions.get(enbox);
    if (importedForSession?.has(cacheKey)) return;
    const remote = await enbox.dwn.modules.query({ from: enbox.connectedDid, filter: { module } });
    if (remote.status.code !== 200) throw this.remoteError(remote.status.code);
    const configured = remote.modules.find(item => item.definition.module === module);
    if (!configured || !authoredModuleDefinitionsEqual(bundle.definition, configured.definition))
      throw new BackgroundDwnError(
        'The installed module differs from this directory version. Renew access after reviewing the definition.',
        'BACKGROUND_MODULE_OUTDATED',
        403,
      );
    for (const uri of Object.values(bundle.definition.uses ?? {})) {
      const dependency = await this.options.resolveBundle(uri, enbox);
      if (!dependency)
        throw new BackgroundDwnError(
          'A module dependency is missing from the directory.',
          'BACKGROUND_MODULE_MISSING',
          409,
        );
      await this.importOwnerDefinitions(enbox, dependency, visited);
    }
    // Copy the already owner-signed configuration into the disposable local
    // crypto workspace. This neither authors nor installs a remote module.
    const imported = await enbox.dwn.importModuleConfiguration(configured.toJSON());
    if (imported.status.code >= 300 && imported.status.code !== 409) throw this.remoteError(imported.status.code);
    if (!importedForSession) {
      importedForSession = new Set<string>();
      this.importedDefinitions.set(enbox, importedForSession);
    }
    importedForSession.add(cacheKey);
  }
  close(): void {
    this.db.close();
  }
}
