import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DwnInterface } from '@enbox/agent';
import type { Enbox } from '@enbox/api';
import type { RecordsWriteMessage } from '@enbox/dwn-sdk-js';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { classifyNotebookWriteResult } from '@briand/shared/notebook-crdt';
import { canonicalJson, type ProtocolBundle } from '@briand/shared/record-schema';
import { currentWriteGrant, importOwnerDefinitions, readVersion } from './dwn-helpers.js';
import {
  BackgroundDwnError,
  digest,
  preparedMessageDelegateDid,
  remoteError,
  type OutboxContext,
  type PreparedWrite,
  type RecordVersionInfo,
} from './types.js';

export function initBackgroundDwnSchema(db: DatabaseSync): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS background_dwn_outbox (
        operation_id TEXT PRIMARY KEY, digest TEXT NOT NULL, record_id TEXT NOT NULL,
        data_cid TEXT NOT NULL, message_json TEXT NOT NULL, encrypted_data BLOB NOT NULL,
        state TEXT NOT NULL, expected_data_cid TEXT, created_at TEXT NOT NULL, committed_at TEXT
      );
      CREATE TABLE IF NOT EXISTS background_dwn_deletes (
        operation_id TEXT PRIMARY KEY, digest TEXT NOT NULL, record_id TEXT NOT NULL,
        message_json TEXT NOT NULL, committed INTEGER NOT NULL DEFAULT 0, delegate_did TEXT
      );
      CREATE TABLE IF NOT EXISTS background_dwn_job_operations (job_id TEXT NOT NULL, operation_id TEXT NOT NULL, PRIMARY KEY(job_id,operation_id));
      CREATE TABLE IF NOT EXISTS background_dwn_forgotten_jobs (job_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS background_dwn_forgotten_records (record_id TEXT PRIMARY KEY);`);
  const outboxCols = db.prepare('PRAGMA table_info(background_dwn_outbox)').all() as Array<{ name?: string }>;
  if (!outboxCols.some(col => col.name === 'delegate_did')) {
    db.exec('ALTER TABLE background_dwn_outbox ADD COLUMN delegate_did TEXT');
  }
  const deleteCols = db.prepare('PRAGMA table_info(background_dwn_deletes)').all() as Array<{ name?: string }>;
  if (!deleteCols.some(col => col.name === 'delegate_did')) {
    db.exec('ALTER TABLE background_dwn_deletes ADD COLUMN delegate_did TEXT');
  }
}

export function assertNotForgotten(db: DatabaseSync, op: BackgroundDataOperation): void {
  if (op.sourceJobId && db.prepare('SELECT 1 FROM background_dwn_forgotten_jobs WHERE job_id=?').get(op.sourceJobId)) {
    throw new BackgroundDwnError('This source was forgotten.', 'SOURCE_FORGOTTEN', 410);
  }
  if (
    'recordId' in op &&
    op.recordId &&
    db.prepare('SELECT 1 FROM background_dwn_forgotten_records WHERE record_id=?').get(op.recordId)
  ) {
    throw new BackgroundDwnError('This record was forgotten.', 'SOURCE_FORGOTTEN', 410);
  }
}

export function forgetOutboxSources(db: DatabaseSync, recordIds: readonly string[], jobIds: readonly string[]): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const id of recordIds) {
      db.prepare('INSERT OR IGNORE INTO background_dwn_forgotten_records(record_id) VALUES(?)').run(id);
    }
    for (const id of jobIds) {
      db.prepare('INSERT OR IGNORE INTO background_dwn_forgotten_jobs(job_id) VALUES(?)').run(id);
    }
    db.exec(
      "UPDATE background_dwn_outbox SET message_json='',encrypted_data=x'',state='forgotten' WHERE record_id IN (SELECT record_id FROM background_dwn_forgotten_records) OR operation_id IN (SELECT operation_id FROM background_dwn_job_operations WHERE job_id IN (SELECT job_id FROM background_dwn_forgotten_jobs));",
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function markOutboxCommitted(db: DatabaseSync, operationId: string): void {
  db.prepare(
    "UPDATE background_dwn_outbox SET state='committed',message_json='',encrypted_data=x'',committed_at=? WHERE operation_id=?",
  ).run(new Date().toISOString(), operationId);
}

function deletePreparedOutbox(db: DatabaseSync, operationId: string): void {
  db.prepare("DELETE FROM background_dwn_outbox WHERE operation_id=? AND state='prepared'").run(operationId);
}

export async function executeOutboxWrite(
  ctx: OutboxContext,
  options: {
    enbox: Enbox;
    bundle: ProtocolBundle;
    module: string;
    path: string;
    operationId: string;
    sourceJobId?: string;
    hash: string;
    expectedDataCid?: string | null;
    conflictMessage?: string;
    recordConflictMessage: string;
    encryptionErrorMessage: string;
    trust202OnSend?: boolean;
    prepare: (delegatedGrant: Awaited<ReturnType<typeof currentWriteGrant>>) => Promise<{
      draft: { message?: RecordsWriteMessage; data?: unknown };
      knownPrevious?: RecordVersionInfo;
      skipInitialObserve?: boolean;
      afterDraft?: (message: RecordsWriteMessage) => Promise<void>;
    }>;
    assertActive: () => void;
  },
): Promise<{ recordId: string; dataCid: string }> {
  const { enbox, bundle, module, path, operationId, sourceJobId, hash, assertActive } = options;
  if (sourceJobId) {
    ctx.db
      .prepare('INSERT OR IGNORE INTO background_dwn_job_operations(job_id,operation_id) VALUES(?,?)')
      .run(sourceJobId, operationId);
  }
  let prepared = ctx.db.prepare('SELECT * FROM background_dwn_outbox WHERE operation_id=?').get(operationId) as
    | PreparedWrite
    | undefined;
  if (prepared?.state === 'forgotten') {
    throw new BackgroundDwnError('This source was forgotten.', 'SOURCE_FORGOTTEN', 410);
  }
  if (prepared && prepared.digest !== hash) {
    throw new BackgroundDwnError(
      options.conflictMessage ?? 'This operation key was already used for different data.',
      'BACKGROUND_OPERATION_CONFLICT',
      409,
    );
  }
  // A current DWN permission is mandatory even when replaying a prepared write.
  const delegatedGrant = await currentWriteGrant(enbox, module, path, DwnInterface.RecordsWrite);
  const preparedDelegate = prepared ? preparedMessageDelegateDid(prepared) : undefined;
  if (
    prepared &&
    prepared.state === 'prepared' &&
    preparedDelegate &&
    enbox.delegateDid &&
    preparedDelegate !== enbox.delegateDid
  ) {
    const observedBefore = await readVersion(enbox, prepared.record_id, module, path);
    if (observedBefore?.cid === prepared.data_cid) {
      assertActive();
      markOutboxCommitted(ctx.db, operationId);
      return { recordId: prepared.record_id, dataCid: prepared.data_cid };
    }
    deletePreparedOutbox(ctx.db, operationId);
    prepared = undefined;
  }
  let skipInitialObserve = false;
  let knownPrevious: RecordVersionInfo | undefined;
  if (!prepared) {
    await importOwnerDefinitions(ctx, enbox, bundle, new Set());
    const preparedDraft = await options.prepare(delegatedGrant);
    const { draft } = preparedDraft;
    if (!draft.message?.encryption || !(draft.data instanceof Blob)) {
      throw new BackgroundDwnError(options.encryptionErrorMessage, 'BACKGROUND_ENCRYPTION_REQUIRED', 403);
    }
    if (preparedDraft.afterDraft) {
      await preparedDraft.afterDraft(draft.message);
    }
    const encrypted = Buffer.from(await draft.data.arrayBuffer());
    const recordId = draft.message.recordId;
    const cid = draft.message.descriptor.dataCid;
    assertActive();
    ctx.db
      .prepare(
        "INSERT INTO background_dwn_outbox(operation_id,digest,record_id,data_cid,message_json,encrypted_data,state,expected_data_cid,created_at,delegate_did) VALUES(?,?,?,?,?,?,'prepared',?,?,?)",
      )
      .run(
        operationId,
        hash,
        recordId,
        cid,
        JSON.stringify(draft.message),
        encrypted,
        options.expectedDataCid ?? null,
        new Date().toISOString(),
        enbox.delegateDid ?? null,
      );
    prepared = ctx.db
      .prepare('SELECT * FROM background_dwn_outbox WHERE operation_id=?')
      .get(operationId) as unknown as PreparedWrite;
    skipInitialObserve = Boolean(preparedDraft.skipInitialObserve);
    knownPrevious = preparedDraft.knownPrevious;
  }
  if (prepared.state === 'committed') {
    return { recordId: prepared.record_id, dataCid: prepared.data_cid };
  }
  // For fresh writes prepared in this call, new records cannot exist remotely yet
  // and updates already checked `knownPrevious` above; outbox replays still probe remote state.
  const observed = skipInitialObserve ? knownPrevious : await readVersion(enbox, prepared.record_id, module, path);
  if (observed?.cid !== prepared.data_cid) {
    if (observed && observed.cid !== prepared.expected_data_cid) {
      throw new BackgroundDwnError(options.recordConflictMessage, 'BACKGROUND_RECORD_CONFLICT', 409);
    }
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
      if (errStatus === 413 || errStatus === 507 || errStatus === 402) throw remoteError(errStatus);
      throw err;
    }
    if (sent.reply.status.code === 401 || sent.reply.status.code === 403) {
      ctx.importedDefinitions.delete(enbox);
      const verifiedOnRefusal = await readVersion(enbox, prepared.record_id, module, path).catch(() => undefined);
      if (verifiedOnRefusal?.cid === prepared.data_cid) {
        assertActive();
        markOutboxCommitted(ctx.db, operationId);
        return { recordId: prepared.record_id, dataCid: prepared.data_cid };
      }
      deletePreparedOutbox(ctx.db, operationId);
      throw Object.assign(remoteError(sent.reply.status.code), { unsent: true });
    }
    if (![200, 202, 409].includes(sent.reply.status.code)) {
      const err = remoteError(sent.reply.status.code);
      (err as { dwnReply?: unknown }).dwnReply = sent.reply.status as {
        detail?: string;
        info?: Record<string, unknown>;
      };
      throw err;
    }
    if (sent.reply.status.code === 409) {
      ctx.importedDefinitions.delete(enbox);
    }
    if (!(options.trust202OnSend && sent.reply.status.code === 202)) {
      const verified = await readVersion(enbox, prepared.record_id, module, path, { unsent: false });
      if (verified?.cid !== prepared.data_cid) {
        const err = remoteError(503);
        if (sent.reply.status.code === 409) {
          const replyStatus = sent.reply.status as {
            code?: number;
            detail?: string;
            errorCode?: string;
            info?: Record<string, unknown>;
          };
          (err as { dwnReply?: unknown }).dwnReply = replyStatus;
          if (
            classifyNotebookWriteResult({
              code: replyStatus.code ?? 409,
              errorCode: replyStatus.errorCode,
              info: replyStatus.info,
            }) === 'backstop'
          ) {
            deletePreparedOutbox(ctx.db, operationId);
          }
        }
        throw err;
      }
    }
  }
  assertActive();
  markOutboxCommitted(ctx.db, operationId);
  return { recordId: prepared.record_id, dataCid: prepared.data_cid };
}

/**
 * Verified encrypted binary write helper shared by `files/v1` (`file/content`) and
 * `notebook/v1` (`notebook/page/delta`), backed by the SQLite outbox for idempotent retries.
 */
export async function writeBinaryRecord(
  ctx: OutboxContext,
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
    digest?: string;
  },
  assertActive: () => void,
): Promise<{ recordId: string; dataCid: string }> {
  const hash =
    input.digest ??
    digest(
      canonicalJson({
        module: input.module,
        path: input.path,
        parentContextId: input.parentContextId ?? null,
        dataFormat: input.dataFormat,
        sha256: createHash('sha256').update(input.bytes).digest('hex'),
      }),
    );
  return executeOutboxWrite(ctx, {
    enbox,
    bundle,
    module: input.module,
    path: input.path,
    operationId: input.operationId,
    sourceJobId: input.sourceJobId,
    hash,
    conflictMessage: 'This operation key was already used for different binary data.',
    recordConflictMessage: 'The binary record already exists with different content.',
    encryptionErrorMessage: 'The delegate could not prepare an encrypted binary write.',
    assertActive,
    prepare: async delegatedGrant => {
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
      return { draft };
    },
  });
}
