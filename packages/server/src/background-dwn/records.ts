import { DwnInterface } from '@enbox/agent';
import type { Enbox } from '@enbox/api';
import type { RecordsDeleteMessage } from '@enbox/dwn-sdk-js';
import type {
  BackgroundDataOperation,
  BackgroundDataRecord,
  BackgroundDataResult,
} from '@briand/shared/background-data';
import { canonicalJson, isRecord, protocolPaths, type ProtocolBundle } from '@briand/shared/record-schema';
import { hasCurrentModuleGrants } from '../mcp/stores/index.js';
import { isCrdtDeltaPath } from '../mcp/record-cursor.js';
import { validateImportedSchema } from '../schema-validation.js';
import {
  currentWriteGrant,
  decodeRecordEnvelope,
  importOwnerDefinitions,
  publishAudienceControls,
  readVersion,
} from './dwn-helpers.js';
import { executeOutboxWrite } from './outbox.js';
import { BackgroundDwnError, digest, preparedMessageDelegateDid, remoteError, type OutboxContext } from './types.js';

type ModuleOperation = Extract<
  BackgroundDataOperation,
  { operation: 'check-access' | 'exists' | 'read-record' | 'query' | 'delete' | 'commit' }
>;

export async function commitRecord(
  ctx: OutboxContext,
  enbox: Enbox,
  bundle: ProtocolBundle,
  op: Extract<BackgroundDataOperation, { operation: 'commit' }>,
  assertActive: () => void,
  allowedModules: readonly string[],
): Promise<BackgroundDataResult> {
  const { sourceJobId, ...semantic } = op;
  const path = protocolPaths(bundle).find(item => item.path === op.path)!;
  const committed = await executeOutboxWrite(ctx, {
    enbox,
    bundle,
    module: op.module,
    path: op.path,
    operationId: op.operationId,
    sourceJobId,
    hash: digest(canonicalJson(semantic)),
    expectedDataCid: op.expectedDataCid ?? null,
    recordConflictMessage: 'The record changed while this write was pending.',
    encryptionErrorMessage: 'The delegate could not prepare an encrypted write.',
    trust202OnSend: true,
    assertActive,
    prepare: async delegatedGrant => {
      const previous = op.recordId ? await readVersion(enbox, op.recordId, op.module, op.path) : undefined;
      if (
        op.recordId &&
        (!previous ||
          previous.cid !== op.expectedDataCid ||
          previous.descriptor.module !== op.module ||
          previous.descriptor.modulePath !== op.path)
      ) {
        throw new BackgroundDwnError(
          'This record changed. Review the latest version before updating it.',
          'BACKGROUND_RECORD_CONFLICT',
          409,
        );
      }
      const data = op.data;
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
      return {
        draft,
        knownPrevious: previous,
        skipInitialObserve: true,
        afterDraft: message => publishAudienceControls(ctx, enbox, bundle, message, allowedModules, assertActive),
      };
    },
  });
  return { committed: true, recordId: committed.recordId, dataCid: committed.dataCid };
}

async function removeRecord(
  ctx: OutboxContext,
  enbox: Enbox,
  op: Extract<BackgroundDataOperation, { operation: 'delete' }>,
  assertActive: () => void,
): Promise<BackgroundDataResult> {
  const { sourceJobId, ...semantic } = op;
  const hash = digest(canonicalJson(semantic));
  if (sourceJobId) {
    ctx.db
      .prepare('INSERT OR IGNORE INTO background_dwn_job_operations(job_id,operation_id) VALUES(?,?)')
      .run(sourceJobId, op.operationId);
  }
  let prepared = ctx.db.prepare('SELECT * FROM background_dwn_deletes WHERE operation_id=?').get(op.operationId) as
    | { digest: string; message_json: string; committed: number; delegate_did?: string | null }
    | undefined;
  if (prepared && prepared.digest !== hash) {
    throw new BackgroundDwnError(
      'This operation key was already used for different data.',
      'BACKGROUND_OPERATION_CONFLICT',
      409,
    );
  }
  const delegatedGrant = await currentWriteGrant(enbox, op.module, op.path, DwnInterface.RecordsDelete);
  if (prepared?.committed) return { deleted: true, recordId: op.recordId };
  const preparedDelegate = prepared ? preparedMessageDelegateDid(prepared) : undefined;
  if (
    prepared &&
    !prepared.committed &&
    preparedDelegate &&
    enbox.delegateDid &&
    preparedDelegate !== enbox.delegateDid
  ) {
    const observedBefore = await readVersion(enbox, op.recordId, op.module, op.path);
    if (!observedBefore) {
      assertActive();
      ctx.db
        .prepare("UPDATE background_dwn_deletes SET committed=1,message_json='' WHERE operation_id=?")
        .run(op.operationId);
      return { deleted: true, recordId: op.recordId };
    }
    ctx.db.prepare('DELETE FROM background_dwn_deletes WHERE operation_id=? AND committed=0').run(op.operationId);
    prepared = undefined;
  }
  const current = await readVersion(enbox, op.recordId, op.module, op.path);
  if (current && current.cid !== op.expectedDataCid) {
    throw new BackgroundDwnError(
      'This record changed after the captured save. Review its latest version before undoing.',
      'BACKGROUND_RECORD_CONFLICT',
      409,
    );
  }
  if (!prepared) {
    if (!current) {
      throw new BackgroundDwnError('The captured record no longer exists.', 'BACKGROUND_RECORD_MISSING', 409);
    }
    assertActive();
    const draft = await enbox.agent.processDwnRequest({
      author: enbox.connectedDid,
      target: enbox.connectedDid,
      granteeDid: enbox.delegateDid,
      messageType: DwnInterface.RecordsDelete,
      store: false,
      messageParams: { recordId: op.recordId, delegatedGrant },
    });
    if (!draft.message) throw remoteError(503);
    const messageJson = JSON.stringify(draft.message);
    ctx.db
      .prepare(
        'INSERT INTO background_dwn_deletes(operation_id,digest,record_id,message_json,delegate_did) VALUES(?,?,?,?,?)',
      )
      .run(op.operationId, hash, op.recordId, messageJson, enbox.delegateDid ?? null);
    prepared = { digest: hash, message_json: messageJson, committed: 0, delegate_did: enbox.delegateDid ?? null };
  }
  if (current) {
    assertActive();
    const sent = await enbox.agent.sendDwnRequest({
      author: enbox.connectedDid,
      target: enbox.connectedDid,
      messageType: DwnInterface.RecordsDelete,
      rawMessage: JSON.parse(prepared.message_json) as RecordsDeleteMessage,
    });
    if (sent.reply.status.code === 401 || sent.reply.status.code === 403) {
      ctx.importedDefinitions.delete(enbox);
      const stillPresent = await readVersion(enbox, op.recordId, op.module, op.path).catch(() => current);
      if (!stillPresent) {
        assertActive();
        ctx.db
          .prepare("UPDATE background_dwn_deletes SET committed=1,message_json='' WHERE operation_id=?")
          .run(op.operationId);
        return { deleted: true, recordId: op.recordId };
      }
      ctx.db.prepare('DELETE FROM background_dwn_deletes WHERE operation_id=? AND committed=0').run(op.operationId);
      throw Object.assign(remoteError(sent.reply.status.code), { unsent: true });
    }
    if (![200, 202, 404, 409].includes(sent.reply.status.code)) throw remoteError(sent.reply.status.code);
    if (await readVersion(enbox, op.recordId, op.module, op.path, { unsent: false })) throw remoteError(503);
  }
  assertActive();
  ctx.db
    .prepare("UPDATE background_dwn_deletes SET committed=1,message_json='' WHERE operation_id=?")
    .run(op.operationId);
  return { deleted: true, recordId: op.recordId };
}

export async function handleModuleOperation(
  ctx: OutboxContext,
  enbox: Enbox,
  op: ModuleOperation,
  assertActive: () => void,
  allowedModules: readonly string[],
): Promise<BackgroundDataResult> {
  if (!allowedModules.includes(op.module)) {
    throw new BackgroundDwnError(
      'Authorize background access to this module in your wallet.',
      'BACKGROUND_PERMISSION_REQUIRED',
      403,
    );
  }
  const bundle = await ctx.resolveBundle(op.module, enbox);
  if (!bundle || bundle.definition.module !== op.module) {
    throw new BackgroundDwnError('This module definition is not available.', 'BACKGROUND_MODULE_MISSING', 409);
  }
  if (op.operation === 'check-access') {
    const methods = [DwnInterface.RecordsQuery, DwnInterface.RecordsRead];
    if (op.access === 'write') methods.push(DwnInterface.RecordsWrite);
    if (op.access === 'delete') methods.push(DwnInterface.RecordsDelete);
    if (!(await hasCurrentModuleGrants(enbox, op.module, undefined, methods, true))) {
      throw Object.assign(remoteError(403), { unsent: true });
    }
    // The selected delegate has current grants. Also require the matching
    // wallet-installed definition before marking a permission request ready.
    await importOwnerDefinitions(ctx, enbox, bundle, new Set());
    assertActive();
    return { ready: true };
  }
  if (op.operation === 'exists') {
    if (!op.recordId || op.recordId.length > 256) {
      throw new BackgroundDwnError('Provide a record ID to verify.', 'INVALID_RECORD_ID', 400);
    }
    const result = await enbox.dwn.records.read({
      from: enbox.connectedDid,
      filter: { recordId: op.recordId, module: op.module, ...(op.path ? { modulePath: op.path } : {}) },
    });
    if (result.status.code === 404) return { exists: false };
    if (result.status.code !== 200) throw remoteError(result.status.code);
    return { exists: result.record?.rawMessage?.descriptor?.method === 'Write' };
  }
  if (op.operation === 'read-record') {
    if (!op.recordId || op.recordId.length > 256) {
      throw new BackgroundDwnError('Provide a record ID to read.', 'INVALID_RECORD_ID', 400);
    }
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
    if (result.status.code !== 200 || !result.record) throw remoteError(result.status.code);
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
    return {
      record: await decodeRecordEnvelope(record, op.module, resolvedPath),
    };
  }
  const path = protocolPaths(bundle).find(item => item.path === op.path);
  if (
    !path ||
    !path.supported ||
    path.role ||
    !path.dataFormats.includes('application/json') ||
    isCrdtDeltaPath(op.module, op.path)
  ) {
    throw new BackgroundDwnError(
      'This record path needs a specialized application.',
      'BACKGROUND_PATH_UNSUPPORTED',
      422,
    );
  }
  if (op.operation === 'query') {
    if (path.parentPath && !op.parentContextId) {
      throw new BackgroundDwnError('Choose the parent record for this collection.', 'PARENT_REQUIRED', 400);
    }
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
    if (result.status.code !== 200) throw remoteError(result.status.code);
    const records: BackgroundDataRecord[] = [];
    for (const record of result.records ?? []) {
      records.push(await decodeRecordEnvelope(record, op.module, op.path));
    }
    return { records, ...(result.cursor ? { cursor: result.cursor } : {}) };
  }
  if (op.operation === 'delete') {
    if (!op.operationId || op.operationId.length > 240 || !op.recordId || !op.expectedDataCid) {
      throw new BackgroundDwnError('Provide the record version to undo.', 'INVALID_BACKGROUND_DELETE');
    }
    return ctx.runSingleFlight(op.operationId, () => removeRecord(ctx, enbox, op, assertActive));
  }
  if (!op.operationId || op.operationId.length > 240 || !isRecord(op.data)) {
    throw new BackgroundDwnError('Invalid record operation.', 'INVALID_BACKGROUND_WRITE');
  }
  if (op.recordId && !op.expectedDataCid) {
    throw new BackgroundDwnError(
      'Updates must name the record version they replace.',
      'BACKGROUND_VERSION_REQUIRED',
      409,
    );
  }
  if (path.immutable && op.recordId) {
    throw new BackgroundDwnError('This record is immutable.', 'BACKGROUND_IMMUTABLE', 409);
  }
  if (!path.encrypted) {
    throw new BackgroundDwnError(
      'Background capture requires an encrypted record path.',
      'BACKGROUND_PUBLIC_WRITE_REVIEW',
      403,
    );
  }
  if (path.schema) {
    const valid = await validateImportedSchema(path.schema, bundle.schemas, op.data);
    if (!valid.valid) {
      throw new BackgroundDwnError(
        'The extracted record does not match its module schema.',
        'BACKGROUND_SCHEMA_INVALID',
        422,
      );
    }
  }
  return ctx.runSingleFlight(op.operationId, () => commitRecord(ctx, enbox, bundle, op, assertActive, allowedModules));
}
