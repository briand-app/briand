import { createHash } from 'node:crypto';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { FILES_PROTOCOL_URI, schemaAllowsFileReference } from '@briand/shared/files-protocol';
import { detectCredentialLeak } from '@briand/shared/memory';
import { captureDescriptors } from '@briand/shared/module-directory';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import { appPathParent } from '@briand/shared/personal-apps';
import { canonicalJson, isRecord, type ProtocolBundle, validRecordParent } from '@briand/shared/record-schema';
import type { CaptureFileLink, CaptureFileRequest } from '@briand/shared/workspace-protocol';
import { BackgroundJobError } from '../../background-jobs.js';
import { type CaptureInput, MAX_CAPTURE_BATCH_RECORDS, MAX_CAPTURE_CANDIDATES } from '../../capture-service.js';
import { completeDateTimes, knownTimeZone } from '../../record-repair.js';
import { watchlistCandidates } from '../../record-requests.js';
import { validateImportedSchema } from '../../schema-validation.js';
import { verifyFileSelectionHandle } from '../file-selection.js';
import { schemaProblems } from '../presentation.js';
import { isCrdtDeltaPath } from '../record-cursor.js';
import {
  type McpServerContext,
  type McpToolHandler,
  MemoryMcpError,
  parentContext,
  permissionMissing,
} from '../server/types.js';
import { verifyRecordVersionHandle } from '../version-handles.js';

type ParentInput = { protocol?: string; path: string; data: Record<string, unknown>; parentContextId?: string };

interface RecordRequestRow {
  protocol: string;
  path?: string;
  operation: 'create' | 'update';
  recordId?: string;
  expectedVersion?: string;
  removeFields?: string[];
  fileLinks?: Array<{ field: string; selectionRef: string }>;
  fileRequests?: CaptureFileRequest[];
  data: Record<string, unknown>;
  parentContextId?: unknown;
  parent?: ParentInput;
}

type CaptureDescriptor = ReturnType<typeof captureDescriptors>[number];
type CaptureCandidate = NonNullable<CaptureInput['candidates']>[number];

interface ExistingRecordLookup {
  found: boolean;
  record?: { id: string; data: Record<string, unknown>; dataCid?: string; parentContextId?: string };
  permissionMissing?: boolean;
}

interface ValidatedFileAttachments {
  verifiedFileLinks?: CaptureFileLink[];
  cleanFileRequests?: CaptureFileRequest[];
  withValidationFileStubs: (base: Record<string, unknown>) => Record<string, unknown>;
}

const FORBIDDEN_NOTEBOOK_FIELDS = ['body', 'text', 'content', 'markdown', 'deltas'] as const;

function parseRowParent(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  item: Record<string, unknown>,
  index: number,
  operation: 'create' | 'update',
): ParentInput | undefined {
  if (item.parent === undefined) return undefined;
  if (operation === 'update') {
    throw new MemoryMcpError(`items[${index}] cannot combine parent creation with operation "update".`, 400);
  }
  if (item.parentContextId !== undefined) {
    throw new MemoryMcpError(`items[${index}] cannot specify both parent and parentContextId.`, 400);
  }
  if (
    !isRecord(item.parent) ||
    typeof item.parent.path !== 'string' ||
    !item.parent.path.trim() ||
    !isRecord(item.parent.data) ||
    (item.parent.parentContextId !== undefined && typeof item.parent.parentContextId !== 'string')
  ) {
    throw new MemoryMcpError(`items[${index}].parent needs a path and a data object.`, 400);
  }
  return {
    ...(typeof item.parent.protocol === 'string' && item.parent.protocol.trim()
      ? { protocol: ctx.resolveModuleProtocolUri(item.parent.protocol, entry) }
      : {}),
    path: item.parent.path.trim(),
    data: item.parent.data,
    ...(typeof item.parent.parentContextId === 'string' && item.parent.parentContextId.trim()
      ? { parentContextId: item.parent.parentContextId.trim() }
      : {}),
  };
}

function parseRowFileLinks(
  rawFileLinks: unknown,
  index: number,
): Array<{ field: string; selectionRef: string }> | undefined {
  if (rawFileLinks === undefined) return undefined;
  if (!Array.isArray(rawFileLinks) || rawFileLinks.length > 8) {
    throw new MemoryMcpError(`items[${index}].fileLinks must contain at most 8 entries.`, 400);
  }
  return rawFileLinks.map((rawLink, linkIdx) => {
    if (
      !isRecord(rawLink) ||
      typeof rawLink.field !== 'string' ||
      !rawLink.field.trim() ||
      typeof rawLink.selectionRef !== 'string' ||
      !rawLink.selectionRef.trim()
    ) {
      throw new MemoryMcpError(`items[${index}].fileLinks[${linkIdx}] requires field and selectionRef.`, 400);
    }
    return { field: rawLink.field.trim(), selectionRef: rawLink.selectionRef.trim() };
  });
}

function parseRowFileRequests(rawFileRequests: unknown, index: number): CaptureFileRequest[] | undefined {
  if (rawFileRequests === undefined) return undefined;
  if (!Array.isArray(rawFileRequests) || rawFileRequests.length > 8) {
    throw new MemoryMcpError(`items[${index}].fileRequests must contain at most 8 entries.`, 400);
  }
  return rawFileRequests.map((rawReq, reqIdx) => {
    if (!isRecord(rawReq) || typeof rawReq.field !== 'string' || !rawReq.field.trim() || rawReq.field.length > 80) {
      throw new MemoryMcpError(`items[${index}].fileRequests[${reqIdx}] requires a valid field name.`, 400);
    }
    const label =
      typeof rawReq.label === 'string' && rawReq.label.trim() ? rawReq.label.trim().slice(0, 120) : undefined;
    const accept = Array.isArray(rawReq.accept)
      ? rawReq.accept
          .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
          .map(a => a.trim().slice(0, 80))
          .slice(0, 10)
      : undefined;
    return {
      field: rawReq.field.trim(),
      ...(label ? { label } : {}),
      ...(accept?.length ? { accept } : {}),
    };
  });
}

function parseItemsRow(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  item: unknown,
  index: number,
): RecordRequestRow {
  if (!isRecord(item) || typeof item.protocol !== 'string' || !isRecord(item.data)) {
    throw new MemoryMcpError(`items[${index}] needs a protocol and a data object.`, 400);
  }
  const recordId = typeof item.recordId === 'string' && item.recordId.trim() ? item.recordId.trim() : undefined;
  if (item.operation === 'create' && recordId) {
    throw new MemoryMcpError(
      `items[${index}] cannot combine operation "create" with recordId; use operation "update" or omit operation.`,
      400,
    );
  }
  const operation =
    item.operation === 'update'
      ? 'update'
      : item.operation === 'create'
        ? 'create'
        : item.operation === undefined
          ? recordId
            ? 'update'
            : 'create'
          : undefined;
  if (!operation) throw new MemoryMcpError(`items[${index}].operation must be "create" or "update".`, 400);
  if (operation === 'update' && !recordId) {
    throw new MemoryMcpError(`items[${index}] with operation "update" requires recordId.`, 400);
  }
  if (recordId && recordId.length > 256) throw new MemoryMcpError(`items[${index}].recordId is too long.`, 400);

  let removeFields: string[] | undefined;
  if (item.removeFields !== undefined) {
    if (operation !== 'update') {
      throw new MemoryMcpError(`items[${index}].removeFields is only supported when operation is "update".`, 400);
    }
    if (
      !Array.isArray(item.removeFields) ||
      item.removeFields.length > 20 ||
      item.removeFields.some(f => typeof f !== 'string' || !f.trim() || f.length > 100)
    ) {
      throw new MemoryMcpError(`items[${index}].removeFields must be a list of up to 20 field names.`, 400);
    }
    removeFields = item.removeFields
      .map(f => f.trim())
      .filter(f => !['__proto__', 'constructor', 'prototype'].includes(f));
  }

  const parent = parseRowParent(ctx, entry, item, index, operation);
  const expectedVersion =
    typeof item.expectedVersion === 'string' && item.expectedVersion.trim() ? item.expectedVersion.trim() : undefined;
  if (expectedVersion && operation !== 'update') {
    throw new MemoryMcpError(`items[${index}].expectedVersion requires an update with recordId.`, 400);
  }
  const fileLinks = parseRowFileLinks(item.fileLinks, index);
  const fileRequests = parseRowFileRequests(item.fileRequests, index);

  return {
    protocol: ctx.resolveModuleProtocolUri(item.protocol, entry),
    path: typeof item.path === 'string' ? item.path : undefined,
    operation,
    ...(recordId ? { recordId } : {}),
    ...(expectedVersion ? { expectedVersion } : {}),
    ...(removeFields?.length ? { removeFields } : {}),
    ...(fileLinks?.length ? { fileLinks } : {}),
    ...(fileRequests?.length ? { fileRequests } : {}),
    data: item.data,
    parentContextId: item.parentContextId,
    ...(parent ? { parent } : {}),
  };
}

function parseRecordRequestRows(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string | undefined,
  args: Record<string, unknown>,
  install: boolean,
  sourceText: string,
): RecordRequestRow[] {
  let rows: RecordRequestRow[];
  if (Array.isArray(args.items)) {
    if (args.data !== undefined || args.records !== undefined) {
      throw new MemoryMcpError('Send either items, or protocol with data or records.', 400);
    }
    rows = args.items.map((item, index) => parseItemsRow(ctx, entry, item, index));
  } else {
    if (!protocol) {
      throw new MemoryMcpError(
        'Name the collection: pass protocol, or put each record in items with its protocol.',
        400,
        'DIRECTORY_MODULE_REQUIRED',
      );
    }
    const list = args.records === undefined && args.data !== undefined ? [args.data] : args.records;
    if (!Array.isArray(list) || (args.data !== undefined && args.records !== undefined)) {
      throw new MemoryMcpError(`Provide one record or a list of up to ${MAX_CAPTURE_BATCH_RECORDS} records.`, 400);
    }
    rows = list.map(row => {
      if (!isRecord(row)) throw new MemoryMcpError('Each record must be an object.', 400);
      const wrapped = install && isRecord(row.data);
      return {
        protocol,
        operation: 'create',
        path:
          wrapped && typeof row.path === 'string' ? row.path : typeof args.path === 'string' ? args.path : undefined,
        data: wrapped ? (row.data as Record<string, unknown>) : row,
        parentContextId: wrapped ? (row.parentContextId ?? args.parentContextId) : args.parentContextId,
      };
    });
  }
  if (rows.length < 1 || rows.length > MAX_CAPTURE_BATCH_RECORDS) {
    throw new MemoryMcpError(`Send between one and ${MAX_CAPTURE_BATCH_RECORDS} records.`, 400);
  }
  if (sourceText.length > 64000 || Buffer.byteLength(JSON.stringify(rows)) > 256000) {
    throw new MemoryMcpError('The record request is too large.', 400);
  }
  return rows;
}

function tryReplayRecordPrepareJob(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  rows: RecordRequestRow[],
  args: Record<string, unknown>,
  mcpRequestDigest: string,
): Record<string, unknown> | undefined {
  // Plan 15: Replay of a settled idempotency key returns its prior job and receipt even after the record changed.
  if (typeof args.idempotencyKey !== 'string' || !args.idempotencyKey.trim()) return undefined;
  const explicitBgKey = `capture.records:${ctx.backgroundKey(entry, args.idempotencyKey.trim())}`;
  const existingJob = ctx.options.background!.coordinator.jobs.findByIdempotencyKey(entry.ownerDid, explicitBgKey);
  if (!existingJob) return undefined;
  if (
    existingJob.kind !== 'capture.records' ||
    existingJob.origin?.channel !== 'mcp' ||
    existingJob.origin.actorId !== entry.spiffeId ||
    (ctx.originLineage(existingJob.origin) !== undefined &&
      ctx.originLineage(existingJob.origin) !== ctx.lineage(entry))
  ) {
    throw new BackgroundJobError('This request key was already used for different work.', 'JOB_KEY_CONFLICT', 409);
  }
  const existingInput = ctx.options.background!.coordinator.jobs.input(entry.ownerDid, existingJob.id);
  if (!isRecord(existingInput) || existingInput.mcpRequestDigest !== mcpRequestDigest) return undefined;
  const singleRow = new Set(rows.map(r => r.protocol)).size === 1;
  const existingCands = Array.isArray(existingInput.candidates) ? existingInput.candidates : [];
  const firstCand = isRecord(existingCands[0]) ? existingCands[0] : undefined;
  return {
    ...ctx.presentJobOutcome(existingJob),
    ...(singleRow && typeof firstCand?.module === 'string' && typeof firstCand?.path === 'string'
      ? { protocol: firstCand.module, path: firstCand.path }
      : {}),
  };
}

function assertNotNotebookCollaborativeEdit(row: RecordRequestRow, targetPath: string): void {
  if (row.protocol !== NOTEBOOK_PROTOCOL_URI) return;
  if (isCrdtDeltaPath(row.protocol, targetPath)) {
    throw new MemoryMcpError(
      'Notebook collaborative deltas cannot be edited via record_prepare.',
      400,
      'SPECIALIZED_MODULE_REQUIRED',
    );
  }
  if (
    FORBIDDEN_NOTEBOOK_FIELDS.some(field => Object.hasOwn(row.data, field)) ||
    (row.removeFields ?? []).some(f => (FORBIDDEN_NOTEBOOK_FIELDS as readonly string[]).includes(f))
  ) {
    throw new MemoryMcpError(
      'Edit Notebook page text through the Notebook editor; structured metadata versions cannot authorize collaborative text replacement.',
      400,
      'SPECIALIZED_MODULE_REQUIRED',
    );
  }
}

function createValidationFileStubs(
  verifiedFileLinks?: CaptureFileLink[],
  validatedFileRequests?: Array<CaptureFileRequest & { isArray: boolean }>,
): (base: Record<string, unknown>) => Record<string, unknown> {
  return base => {
    if (!verifiedFileLinks?.length && !validatedFileRequests?.length) return base;
    const copy: Record<string, unknown> = { ...base };
    for (const link of verifiedFileLinks ?? []) {
      const stub = { recordId: link.targetRecordId, moduleUri: FILES_PROTOCOL_URI, modulePath: 'file' };
      if (link.isArray) {
        const prev = Array.isArray(copy[link.field]) ? [...(copy[link.field] as unknown[])] : [];
        prev.push(stub);
        copy[link.field] = prev;
      } else {
        copy[link.field] = stub;
      }
    }
    for (const reqItem of validatedFileRequests ?? []) {
      const stub = { recordId: 'pending-owner-file', moduleUri: FILES_PROTOCOL_URI, modulePath: 'file' };
      if (reqItem.isArray) {
        const prev = Array.isArray(copy[reqItem.field]) ? [...(copy[reqItem.field] as unknown[])] : [];
        prev.push(stub);
        copy[reqItem.field] = prev;
      } else {
        copy[reqItem.field] = stub;
      }
    }
    return copy;
  };
}

function validateRowFileAttachments(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  prefix: string,
  targetSchema: CaptureDescriptor['schema'],
  row: RecordRequestRow,
): ValidatedFileAttachments {
  // Plan 17: Verify opaque owner-approved file selection handles and schema-approved RecordReference fields.
  let verifiedFileLinks: CaptureFileLink[] | undefined;
  if (row.fileLinks?.length) {
    verifiedFileLinks = [];
    for (const link of row.fileLinks) {
      const fieldCheck = schemaAllowsFileReference(targetSchema, link.field);
      if (!fieldCheck.allowed) {
        throw new MemoryMcpError(
          `${prefix}: field "${link.field}" is not a schema-approved RecordReference field for linking Enbox Files.`,
          400,
          'INVALID_FILE_LINK_FIELD',
        );
      }
      const verifiedSel = verifyFileSelectionHandle(
        ctx.versionSecret,
        link.selectionRef,
        { ownerDid: entry.ownerDid, actorId: entry.spiffeId, grantGeneration: ctx.lineage(entry) },
        ctx.now(),
      );
      if (!verifiedSel.ok) {
        throw new MemoryMcpError(
          verifiedSel.reason === 'expired'
            ? `${prefix}: file selection reference expired. Select the file again in Briand.`
            : `${prefix}: file selection reference is invalid or belongs to a different account or tool session.`,
          verifiedSel.reason === 'expired' ? 410 : 403,
          verifiedSel.reason === 'expired' ? 'EXPIRED_FILE_SELECTION' : 'INVALID_FILE_SELECTION',
        );
      }
      verifiedFileLinks.push({
        field: link.field,
        kind: verifiedSel.selection.kind,
        targetRecordId: verifiedSel.selection.targetRecordId,
        isArray: fieldCheck.isArray,
        ...(verifiedSel.selection.name ? { name: verifiedSel.selection.name } : {}),
        ...(verifiedSel.selection.mediaType ? { mediaType: verifiedSel.selection.mediaType } : {}),
        ...(verifiedSel.selection.byteLength !== undefined ? { byteLength: verifiedSel.selection.byteLength } : {}),
        ...(verifiedSel.selection.sha256 ? { sha256: verifiedSel.selection.sha256 } : {}),
      });
    }
  }
  // Item 10: Validate requested owner-approved file attachment fields against the target schema
  // (no file bytes pass through MCP; the owner picks/uploads in Briand at approvalUrl).
  let validatedFileRequests: Array<CaptureFileRequest & { isArray: boolean }> | undefined;
  if (row.fileRequests?.length) {
    const usedFields = new Set((verifiedFileLinks ?? []).map(l => l.field));
    validatedFileRequests = [];
    for (const reqItem of row.fileRequests) {
      const fieldCheck = schemaAllowsFileReference(targetSchema, reqItem.field);
      if (!fieldCheck.allowed) {
        throw new MemoryMcpError(
          `${prefix}: field "${reqItem.field}" is not a schema-approved RecordReference field for linking Enbox Files.`,
          400,
          'INVALID_FILE_LINK_FIELD',
        );
      }
      if (usedFields.has(reqItem.field)) {
        throw new MemoryMcpError(
          `${prefix}: duplicate file attachment specification for field "${reqItem.field}".`,
          400,
          'INVALID_FILE_LINK_FIELD',
        );
      }
      usedFields.add(reqItem.field);
      validatedFileRequests.push({ ...reqItem, isArray: fieldCheck.isArray });
    }
  }
  const cleanFileRequests: CaptureFileRequest[] | undefined = validatedFileRequests?.map(
    ({ isArray: _omit, ...rest }) => rest,
  );
  return {
    verifiedFileLinks,
    cleanFileRequests,
    withValidationFileStubs: createValidationFileStubs(verifiedFileLinks, validatedFileRequests),
  };
}

function isNotFoundError(error: unknown): boolean {
  const err = error as { code?: string; status?: number };
  return err.code === 'NOT_FOUND' || err.status === 404;
}

async function readExistingFromWorkspace(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  path: string,
  recordId: string,
  parentContextId?: string,
): Promise<ExistingRecordLookup> {
  const workspace = ctx.options.background!;
  try {
    const direct = await workspace.readOwnerData(entry.ownerDid, {
      operation: 'read-record',
      module: protocol,
      path,
      recordId,
      ...(parentContextId ? { parentContextId } : {}),
    });
    if (!direct.record) return { found: false };
    return {
      found: true,
      record: {
        id: direct.record.id,
        data: direct.record.data,
        dataCid: direct.record.dataCid,
        parentContextId: direct.record.parentContextId,
      },
    };
  } catch (error) {
    if (isNotFoundError(error)) return { found: false };
    if (permissionMissing(error)) return { found: false, permissionMissing: true };
    // Fallback to connector read when mock coordinator only implements `query`.
    try {
      const res = await workspace.readConnectorRecords(entry.ownerDid, ctx.origin(entry), {
        module: protocol,
        path,
        recordId,
        ...(parentContextId ? { parentContextId } : {}),
      });
      const rec = res && 'record' in res ? res.record : undefined;
      return rec
        ? { found: true, record: { id: rec.id, data: rec.data, parentContextId: rec.parentContextId } }
        : { found: false };
    } catch (fallbackErr) {
      if (isNotFoundError(fallbackErr)) return { found: false };
      if (permissionMissing(fallbackErr)) return { found: false, permissionMissing: true };
      throw fallbackErr;
    }
  }
}

async function readExistingFromStore(
  ctx: McpServerContext,
  protocol: string,
  path: string,
  recordId: string,
  parentContextId?: string,
): Promise<ExistingRecordLookup> {
  try {
    if (ctx.options.store.getLiveModuleRecord) {
      const scopes = await ctx.options.store.liveModuleScopes?.();
      if (scopes && !scopes.includes(protocol)) return { found: false, permissionMissing: true };
      const found = await ctx.options.store.getLiveModuleRecord(protocol, path, recordId, parentContextId);
      return found
        ? {
            found: true,
            record: { id: found.id, data: found.data, dataCid: found.dataCid, parentContextId: found.parentContextId },
          }
        : { found: false };
    }
    if (ctx.options.store.listLiveModuleRecords) {
      const rows = await ctx.options.store.listLiveModuleRecords(protocol, path, parentContextId);
      if (!rows) return { found: false, permissionMissing: true };
      const found = rows.find(row => row.id === recordId);
      return found
        ? {
            found: true,
            record: { id: found.id, data: found.data, dataCid: found.dataCid, parentContextId: found.parentContextId },
          }
        : { found: false };
    }
  } catch (error) {
    if (permissionMissing(error)) return { found: false, permissionMissing: true };
    throw error;
  }
  return { found: false, permissionMissing: true };
}

async function readExistingRecordForUpdate(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  path: string,
  recordId: string,
  parentContextId?: string,
): Promise<ExistingRecordLookup> {
  if (ctx.options.background && entry.moduleAccess?.[protocol]) {
    return readExistingFromWorkspace(ctx, entry, protocol, path, recordId, parentContextId);
  }
  if (entry.allowedProtocols.includes(protocol)) {
    return readExistingFromStore(ctx, protocol, path, recordId, parentContextId);
  }
  return { found: false, permissionMissing: true };
}

async function verifyExpectedRecordVersion(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  params: {
    prefix: string;
    protocol: string;
    targetPath: string;
    recordId: string;
    parentContextId?: string;
    expectedVersion?: string;
  },
): Promise<{ existingLookup: ExistingRecordLookup; verifiedExpectedDataCid?: string }> {
  const { prefix, protocol, targetPath, recordId, parentContextId, expectedVersion } = params;
  // Plan 15: Verify expectedVersion handle BEFORE merging fields, removeFields, duplicate shortcuts, or inferred updates.
  let verifiedExpectedDataCid: string | undefined;
  if (expectedVersion) {
    const verified = verifyRecordVersionHandle(ctx.versionSecret, expectedVersion, {
      ownerDid: entry.ownerDid,
      actorId: entry.spiffeId,
      grantGeneration: ctx.lineage(entry),
      module: protocol,
      path: targetPath,
      parentContextId: parentContextId ?? '',
      recordId,
    });
    if (!verified.ok) {
      throw new MemoryMcpError(
        `${prefix}: expectedVersion is invalid or bound to a different record or session. Call record_search again before editing.`,
        409,
        'STALE_RECORD_VERSION',
      );
    }
    verifiedExpectedDataCid = verified.dataCid;
  }
  const existingLookup = await readExistingRecordForUpdate(ctx, entry, protocol, targetPath, recordId, parentContextId);
  if (verifiedExpectedDataCid) {
    if (existingLookup.permissionMissing) {
      throw new MemoryMcpError(
        `${prefix}: cannot verify expectedVersion without live read access to this record.`,
        403,
        'RECORD_VERSION_UNVERIFIABLE',
      );
    }
    if (!existingLookup.found || !existingLookup.record) {
      throw new MemoryMcpError(
        `${prefix}: target record "${recordId}" no longer exists. Call record_search before editing.`,
        409,
        'STALE_RECORD_VERSION',
      );
    }
    if (!existingLookup.record.dataCid || existingLookup.record.dataCid !== verifiedExpectedDataCid) {
      throw new MemoryMcpError(
        `${prefix}: record "${recordId}" changed since you last read it. Call record_search to inspect the latest version before editing.`,
        409,
        'STALE_RECORD_VERSION',
      );
    }
  }
  return { existingLookup, verifiedExpectedDataCid };
}

interface CandidateBuildBase {
  row: RecordRequestRow;
  bundle: ProtocolBundle;
  target: CaptureDescriptor;
  prefix: string;
  attachments: ValidatedFileAttachments;
  sourceText: string;
  timeZone?: string;
  confidence: number;
  ambiguous: boolean;
  problems: string[];
  candidates: CaptureCandidate[];
}

async function buildUpdateCandidate(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  params: CandidateBuildBase,
): Promise<void> {
  const {
    row,
    bundle,
    target,
    prefix,
    attachments,
    sourceText,
    timeZone,
    confidence,
    ambiguous,
    problems,
    candidates,
  } = params;
  const recordId = row.recordId!;
  const parentContextId = parentContext(target.path, row.parentContextId);
  const { existingLookup, verifiedExpectedDataCid } = await verifyExpectedRecordVersion(ctx, entry, {
    prefix,
    protocol: row.protocol,
    targetPath: target.path,
    recordId,
    parentContextId,
    expectedVersion: row.expectedVersion,
  });

  if (existingLookup.found && existingLookup.record) {
    const merged: Record<string, unknown> = { ...existingLookup.record.data };
    for (const field of row.removeFields ?? []) delete merged[field];
    Object.assign(merged, row.data);
    const completed = completeDateTimes(merged, target.schema, timeZone);
    const check = await validateImportedSchema(
      target.schema!,
      bundle.schemas,
      attachments.withValidationFileStubs(completed),
    );
    if (!check.valid) {
      problems.push(`${prefix}: ${schemaProblems(check.errors)}`);
      return;
    }
    candidates.push({
      operation: 'update',
      ...(row.removeFields?.length ? { replaceData: true } : {}),
      module: row.protocol,
      path: target.path,
      recordId,
      ...(verifiedExpectedDataCid ? { expectedDataCid: verifiedExpectedDataCid } : { requireReview: true }),
      ...(attachments.cleanFileRequests?.length
        ? { requireReview: true, fileRequests: attachments.cleanFileRequests }
        : {}),
      ...(attachments.verifiedFileLinks?.length ? { fileLinks: attachments.verifiedFileLinks } : {}),
      ...(parentContextId ? { parentContextId } : {}),
      data: row.removeFields?.length ? completed : completeDateTimes(row.data, target.schema, timeZone),
      excerpt: sourceText,
      confidence,
      ambiguous,
    });
    return;
  }
  if (!existingLookup.permissionMissing) {
    problems.push(`${prefix}: record "${recordId}" was not found. Call record_search to get the exact recordId.`);
    return;
  }
  if (row.removeFields?.length) {
    problems.push(`${prefix}: read the collection with record_search before removing fields with removeFields.`);
    return;
  }
  const completedPatch = completeDateTimes(row.data, target.schema, timeZone);
  const relaxedSchema = isRecord(target.schema) ? { ...target.schema, required: [] } : target.schema!;
  const check = await validateImportedSchema(
    relaxedSchema,
    bundle.schemas,
    attachments.withValidationFileStubs(completedPatch),
  );
  if (!check.valid) {
    problems.push(`${prefix}: ${schemaProblems(check.errors)}`);
    return;
  }
  candidates.push({
    operation: 'update',
    module: row.protocol,
    path: target.path,
    recordId,
    requireReview: true,
    ...(attachments.cleanFileRequests?.length ? { fileRequests: attachments.cleanFileRequests } : {}),
    ...(attachments.verifiedFileLinks?.length ? { fileLinks: attachments.verifiedFileLinks } : {}),
    ...(parentContextId ? { parentContextId } : {}),
    data: completedPatch,
    excerpt: sourceText,
    confidence,
    ambiguous,
  });
}

async function buildExplicitParentCandidate(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  params: CandidateBuildBase & {
    parentInput: ParentInput;
    completedData: Record<string, unknown>;
    parentKeys: Map<string, string>;
  },
): Promise<void> {
  const {
    row,
    parentInput,
    bundle,
    target,
    prefix,
    attachments,
    completedData,
    sourceText,
    timeZone,
    confidence,
    ambiguous,
    parentKeys,
    problems,
    candidates,
  } = params;
  const expectedParent = appPathParent(bundle, target.path);
  if (!expectedParent) {
    problems.push(`${prefix}: this path is not nested and does not take a parent.`);
    return;
  }
  const parentModule = parentInput.protocol ?? expectedParent.module;
  if (parentModule !== expectedParent.module || parentInput.path !== expectedParent.path) {
    problems.push(`${prefix}: parent must be ${expectedParent.module} path "${expectedParent.path}".`);
    return;
  }
  const parentBundle =
    parentModule === bundle.definition.module ? bundle : await ctx.directoryModule(entry, parentModule);
  const parentTarget = captureDescriptors(parentBundle).find(item => item.path === expectedParent.path);
  if (!parentTarget?.schema) {
    problems.push(`${prefix}: parent path "${expectedParent.path}" cannot be created directly.`);
    return;
  }
  if (parentInput.parentContextId !== undefined) {
    if (!parentTarget.parentPath) {
      problems.push(`${prefix} parent (${parentTarget.path}): root parent path does not accept parentContextId.`);
      return;
    }
    if (!validRecordParent(parentTarget.path, parentInput.parentContextId)) {
      problems.push(`${prefix} parent (${parentTarget.path}): provide a valid grandparent parentContextId or omit it.`);
      return;
    }
  }
  const completedParent = completeDateTimes(parentInput.data, parentTarget.schema, timeZone);
  const parentCheck = await validateImportedSchema(parentTarget.schema, parentBundle.schemas, completedParent);
  if (!parentCheck.valid) {
    problems.push(
      `${prefix} parent (${parentBundle.label} ${parentTarget.path}): ${schemaProblems(parentCheck.errors)}`,
    );
    return;
  }
  const dedupParent = `${parentModule}\0${expectedParent.path}\0${parentInput.parentContextId ?? ''}\0${canonicalJson(completedParent)}`;
  let rootKey = parentKeys.get(dedupParent);
  if (!rootKey) {
    rootKey = `parent:${parentKeys.size}`;
    parentKeys.set(dedupParent, rootKey);
    candidates.push({
      key: rootKey,
      module: parentModule,
      path: expectedParent.path,
      ...(parentInput.parentContextId ? { parentContextId: parentInput.parentContextId } : {}),
      data: completedParent,
      excerpt: sourceText,
      confidence,
      ambiguous,
    });
  }
  candidates.push({
    module: row.protocol,
    path: target.path,
    parentKey: rootKey,
    ...(attachments.cleanFileRequests?.length
      ? { requireReview: true, fileRequests: attachments.cleanFileRequests }
      : {}),
    ...(attachments.verifiedFileLinks?.length ? { fileLinks: attachments.verifiedFileLinks } : {}),
    data: completedData,
    excerpt: sourceText,
    confidence,
    ambiguous,
  });
}

async function buildCreateCandidate(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  params: CandidateBuildBase & { tickerList: boolean; parentKeys: Map<string, string> },
): Promise<void> {
  const {
    row,
    bundle,
    target,
    prefix,
    attachments,
    sourceText,
    timeZone,
    confidence,
    ambiguous,
    tickerList,
    problems,
    candidates,
  } = params;
  const completedData = completeDateTimes(row.data, target.schema, timeZone);
  const check = await validateImportedSchema(
    target.schema!,
    bundle.schemas,
    attachments.withValidationFileStubs(completedData),
  );
  if (!check.valid) problems.push(`${prefix}: ${schemaProblems(check.errors)}`);

  if (row.parent) {
    await buildExplicitParentCandidate(ctx, entry, { ...params, parentInput: row.parent, completedData });
    return;
  }

  const allowPlacementWithoutParent =
    row.parentContextId === undefined &&
    target.path.includes('/') &&
    target.path !== 'watchlist/stock' &&
    Boolean(appPathParent(bundle, target.path));
  const parentContextId =
    tickerList || allowPlacementWithoutParent ? undefined : parentContext(target.path, row.parentContextId);
  candidates.push({
    module: row.protocol,
    path: target.path,
    ...(parentContextId ? { parentContextId } : {}),
    ...(attachments.cleanFileRequests?.length
      ? { requireReview: true, fileRequests: attachments.cleanFileRequests }
      : {}),
    ...(attachments.verifiedFileLinks?.length ? { fileLinks: attachments.verifiedFileLinks } : {}),
    data: completedData,
    excerpt: sourceText,
    confidence,
    ambiguous,
  });
}

async function planRecordRowCandidate(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  params: {
    row: RecordRequestRow;
    index: number;
    totalRows: number;
    sourceText: string;
    timeZone?: string;
    confidence: number;
    ambiguous: boolean;
    tickerList: boolean;
    parentKeys: Map<string, string>;
    problems: string[];
    candidates: CaptureCandidate[];
  },
): Promise<void> {
  const { row, index, totalRows, problems } = params;
  const bundle = await ctx.directoryModule(entry, row.protocol);
  const paths = captureDescriptors(bundle);
  if (!paths.length) {
    throw new MemoryMcpError(
      bundle.workflow || `${bundle.label} needs its own app; it cannot be saved from here.`,
      400,
      'SPECIALIZED_MODULE_REQUIRED',
    );
  }
  const target = paths.find(item => item.path === (row.path ?? paths[0].path));
  if (!target) {
    problems.push(
      `${bundle.label}: ${row.path} is not a supported save path; use ${paths.map(item => item.path).join(' or ')}.`,
    );
    return;
  }
  const prefix =
    totalRows > 1 ? `Record ${index + 1} (${bundle.label} ${target.path})` : `${bundle.label} ${target.path}`;
  assertNotNotebookCollaborativeEdit(row, target.path);
  const attachments = validateRowFileAttachments(ctx, entry, prefix, target.schema, row);
  if (row.operation === 'update' && row.recordId) {
    await buildUpdateCandidate(ctx, entry, { ...params, bundle, target, prefix, attachments });
  } else {
    await buildCreateCandidate(ctx, entry, { ...params, bundle, target, prefix, attachments });
  }
}

/**
 * Queues one capture job for a whole request. `items` may span collections (two bills and a
 * budget), create or update records, and atomically create nested parents. Each record is
 * checked against its schema first, so the model gets a precise, fixable error immediately.
 */
async function submitRecordRequest(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string | undefined,
  args: Record<string, unknown>,
  install: boolean,
  effectiveScopes?: readonly string[],
): Promise<Record<string, unknown>> {
  const sourceText = typeof args.sourceText === 'string' ? args.sourceText : '';
  const timeZone = knownTimeZone(args.timeZone);
  const rows = parseRecordRequestRows(ctx, entry, protocol, args, install, sourceText);
  const mcpRequestDigest = createHash('sha256')
    .update(canonicalJson({ rows, sourceText, ...(timeZone ? { timeZone } : {}) }))
    .digest('hex');
  const replayed = tryReplayRecordPrepareJob(ctx, entry, rows, args, mcpRequestDigest);
  if (replayed) return replayed;
  if (detectCredentialLeak(JSON.stringify(rows)).leaked || detectCredentialLeak(sourceText).leaked) {
    throw new MemoryMcpError('Authentication secrets cannot be saved in module records.', 400, 'CREDENTIAL_BLOCKED');
  }
  // A plain ticker list keeps chat's interpretation: it picks (or creates) the watchlist itself
  // and its defaults never overwrite a holding, so no parent is required from the model.
  const allCreatesWithoutParent = rows.every(
    row => row.operation === 'create' && !row.parent && row.protocol === rows[0].protocol,
  );
  const tickers = allCreatesWithoutParent
    ? watchlistCandidates(sourceText, typeof args.parentContextId === 'string' ? args.parentContextId : undefined)
    : undefined;
  const tickerList = Boolean(tickers?.length && tickers.every(row => row.module === rows[0].protocol));
  const problems: string[] = [];
  const candidates: CaptureCandidate[] = [];
  const parentKeys = new Map<string, string>();
  const confidence = typeof args.confidence === 'number' ? args.confidence : sourceText ? 0.95 : 0;
  const ambiguous = args.ambiguous === true || !sourceText;

  for (const [index, row] of rows.entries()) {
    await planRecordRowCandidate(ctx, entry, {
      row,
      index,
      totalRows: rows.length,
      sourceText,
      timeZone,
      confidence,
      ambiguous,
      tickerList,
      parentKeys,
      problems,
      candidates,
    });
  }
  if (problems.length) {
    throw new MemoryMcpError(
      `Nothing was saved. Fix these fields and call record_prepare again (protocol_list with module shows each field): ${problems.join(' ')}`,
      400,
      'INVALID_RECORD',
    );
  }
  if (candidates.length > MAX_CAPTURE_CANDIDATES) {
    throw new MemoryMcpError(`Send at most ${MAX_CAPTURE_CANDIDATES} total records (including created parents).`, 400);
  }
  await ctx.screenProposalSafety(JSON.stringify(rows));
  if (sourceText.trim()) await ctx.screenProposalSafety(sourceText);

  const planned = tickerList
    ? tickers!.map(row =>
        args.parentContextId === undefined
          ? row
          : { ...row, parentContextId: parentContext(row.path, args.parentContextId) },
      )
    : candidates;
  const key =
    typeof args.idempotencyKey === 'string' && args.idempotencyKey
      ? args.idempotencyKey
      : createHash('sha256').update(canonicalJson({ rows, sourceText })).digest('hex');
  const job = ctx.options.background!.submit(
    entry.ownerDid,
    'capture.records',
    {
      source: 'mcp',
      sourceId: key,
      actorId: entry.spiffeId,
      text: sourceText,
      mcpRequestDigest,
      ...(timeZone ? { timeZone } : {}),
      candidates: planned,
    },
    ctx.backgroundKey(entry, key),
    ctx.origin(entry, effectiveScopes),
  );
  const single = new Set(planned.map(row => row.module)).size === 1;
  return {
    ...ctx.presentJobOutcome(job),
    ...(single ? { protocol: planned[0].module, path: planned[0].path } : {}),
  };
}

export const handleRecordPrepare: McpToolHandler = async (ctx, call, args) => {
  const { entry, effectiveScopes } = call;
  if (ctx.options.background) {
    return submitRecordRequest(
      ctx,
      entry,
      typeof args.protocol === 'string' && args.protocol
        ? ctx.resolveModuleProtocolUri(args.protocol, entry)
        : undefined,
      args,
      false,
      effectiveScopes,
    );
  }
  const protocol = ctx.resolveModuleProtocolUri(String(args.protocol || ''), entry);
  const path = String(args.path || '').trim();
  const idempotencyKey = String(args.idempotencyKey || '').trim();
  const data =
    args.data && typeof args.data === 'object' && !Array.isArray(args.data)
      ? (args.data as Record<string, unknown>)
      : undefined;
  if (!data || !idempotencyKey) {
    throw new MemoryMcpError('Provide data object and idempotencyKey.', 400);
  }
  const listedBundle = (await ctx.directoryBundles(entry)).find(bundle => bundle.definition.module === protocol);
  if (listedBundle && !captureDescriptors(listedBundle).some(item => item.path === path)) {
    throw new MemoryMcpError(
      listedBundle.workflow || 'Choose an allowed capture path.',
      400,
      'SPECIALIZED_MODULE_REQUIRED',
    );
  }
  if (!listedBundle) ctx.assertProtocolAllowed(entry, protocol);
  const serializedData = JSON.stringify(data);
  if (detectCredentialLeak(serializedData).leaked) {
    throw new MemoryMcpError('Raw credentials cannot be staged in module records.', 400, 'CREDENTIAL_BLOCKED');
  }
  await ctx.screenProposalSafety(serializedData);
  if (!ctx.options.store.stagePreparedRecord) {
    throw new MemoryMcpError('This connector cannot stage a record.', 503);
  }
  const payloadDigest = createHash('sha256').update(canonicalJson({ protocol, path, data })).digest('hex');
  const staged = await ctx.options.store.stagePreparedRecord({
    protocol,
    path,
    data,
    actorSpiffeId: entry.spiffeId,
    idempotencyKey,
    grantGeneration: ctx.lineage(entry),
    payloadDigest,
  });
  const approvalUrl = `${ctx.options.siteOrigin ?? 'https://briand.app'}/?approveDraft=${encodeURIComponent(staged.draftId)}`;
  return {
    status: 'draft-prepared',
    committed: false,
    draftId: staged.draftId,
    protocol,
    path,
    installState: 'unknown',
    approvalUrl,
    nextStep: 'Open the prepared request to review and save it.',
  };
};

async function installModuleBackground(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  args: Record<string, unknown>,
  effectiveScopes?: readonly string[],
): Promise<Record<string, unknown>> {
  const protocol = ctx.resolveModuleProtocolUri(String(args.protocol || ''), entry);
  if (Array.isArray(args.records) && args.records.length) {
    return submitRecordRequest(ctx, entry, protocol, args, true, effectiveScopes);
  }
  const bundle = await ctx.directoryModule(entry, protocol);
  if (!captureDescriptors(bundle).length) {
    return { status: 'specialized_workflow', protocol, workflow: bundle.workflow };
  }
  const access = args.access ?? 'read';
  if (access !== 'read' && access !== 'write') throw new MemoryMcpError('Choose read or write access.', 400);
  const key = typeof args.idempotencyKey === 'string' ? args.idempotencyKey.trim() : '';
  if (!key || key.length > 240) {
    throw new MemoryMcpError('Provide a stable idempotencyKey for module_install.', 400);
  }
  const job = ctx.options.background!.submit(
    entry.ownerDid,
    'module.access',
    { module: protocol, access },
    ctx.backgroundKey(entry, key),
    ctx.origin(entry, effectiveScopes),
  );
  return ctx.presentJobOutcome(job);
}

async function installModuleLocal(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const uri = ctx.resolveModuleProtocolUri(String(args.protocol ?? ''), entry);
  const bundle = await ctx.directoryModule(entry, uri);
  const paths = captureDescriptors(bundle).map(path => path.path);
  if (!paths.length) return { status: 'specialized_workflow', protocol: uri, workflow: bundle.workflow };
  const resolvedUri = bundle.definition.module;
  const stagedDraftIds: string[] = [];
  const rawRecords = Array.isArray(args.records) ? args.records.slice(0, MAX_CAPTURE_BATCH_RECORDS) : [];
  const rawKey = typeof args.idempotencyKey === 'string' ? args.idempotencyKey.trim() : '';
  if (!rawRecords.length && (!rawKey || rawKey.length > 240)) {
    throw new MemoryMcpError('Provide a stable idempotencyKey for module_install.', 400);
  }
  const baseKey =
    rawKey || `mod-install-${createHash('sha256').update(`${resolvedUri}:${ctx.now()}`).digest('hex').slice(0, 12)}`;
  const defaultPath = paths[0];

  for (let idx = 0; idx < rawRecords.length; idx++) {
    const item = rawRecords[idx];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const itemObj = item as Record<string, unknown>;
    const recPath = typeof itemObj.path === 'string' && itemObj.path.trim() ? itemObj.path.trim() : defaultPath;
    if (!paths.includes(recPath)) throw new MemoryMcpError('Choose an allowed capture path.', 400);
    const recData =
      itemObj.data && typeof itemObj.data === 'object' && !Array.isArray(itemObj.data)
        ? (itemObj.data as Record<string, unknown>)
        : itemObj;
    const serialized = JSON.stringify(recData);
    if (detectCredentialLeak(serialized).leaked) {
      throw new MemoryMcpError('Raw credentials cannot be staged in module records.', 400, 'CREDENTIAL_BLOCKED');
    }
    await ctx.screenProposalSafety(serialized);
    if (ctx.options.store.stagePreparedRecord) {
      const payloadDigest = createHash('sha256')
        .update(canonicalJson({ protocol: resolvedUri, path: recPath, data: recData }))
        .digest('hex');
      const staged = await ctx.options.store.stagePreparedRecord({
        protocol: resolvedUri,
        path: recPath,
        data: recData,
        actorSpiffeId: entry.spiffeId,
        idempotencyKey: `${baseKey}-${idx}`,
        grantGeneration: ctx.lineage(entry),
        payloadDigest,
      });
      stagedDraftIds.push(staged.draftId);
    }
  }

  const approvalUrl = stagedDraftIds.length
    ? `${ctx.options.siteOrigin ?? 'https://briand.app'}/?approveDraft=${encodeURIComponent(stagedDraftIds[0])}`
    : `${ctx.options.siteOrigin ?? 'https://briand.app'}/?view=data&module=${encodeURIComponent(resolvedUri)}`;
  return {
    status: 'wallet-approval-required',
    protocol: resolvedUri,
    label: bundle.label,
    paths,
    committed: false,
    stagedDraftCount: stagedDraftIds.length,
    stagedDraftIds,
    approvalUrl,
    nextStep: 'Open the wallet request to approve the module and access.',
  };
}

export const handleModuleInstall: McpToolHandler = async (ctx, call, args) => {
  const hasCompatRecords = args.records !== undefined;
  if (hasCompatRecords && (!Array.isArray(args.records) || args.records.length === 0)) {
    throw new MemoryMcpError('records must be a non-empty list when staging records through module_install.', 400);
  }
  if (hasCompatRecords && args.access !== undefined) {
    throw new MemoryMcpError(
      'Do not combine access with records in module_install; use record_prepare to stage records.',
      400,
    );
  }
  if (ctx.options.background) {
    return installModuleBackground(ctx, call.entry, args, call.effectiveScopes);
  }
  return installModuleLocal(ctx, call.entry, args);
};
