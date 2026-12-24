import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { FILES_PROTOCOL_URI, schemaAllowsFileReference } from '@briand/shared/files-protocol';
import type { captureDescriptors } from '@briand/shared/module-directory';
import type { CaptureFileRequest } from '@briand/shared/workspace-protocol';
import { type McpServerContext, MemoryMcpError } from '../server/types.js';
import { isPermissionError } from '../stores/enbox-assistant-queries.js';
import { verifyRecordVersionHandle } from '../version-handles.js';

export type ParentInput = { protocol?: string; path: string; data: Record<string, unknown>; parentContextId?: string };

export interface RecordRequestRow {
  protocol: string;
  path?: string;
  operation: 'create' | 'update';
  recordId?: string;
  expectedVersion?: string;
  removeFields?: string[];
  fileRequests?: CaptureFileRequest[];
  data: Record<string, unknown>;
  parentContextId?: unknown;
  parent?: ParentInput;
}

export type CaptureDescriptor = ReturnType<typeof captureDescriptors>[number];

export interface ValidatedFileAttachments {
  cleanFileRequests?: CaptureFileRequest[];
  withValidationFileStubs: (base: Record<string, unknown>) => Record<string, unknown>;
}

interface ExistingRecordLookup {
  found: boolean;
  record?: { id: string; data: Record<string, unknown>; dataCid?: string; parentContextId?: string };
  permissionMissing?: boolean;
}

const PROTO_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseItemsRow(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  item: Record<string, unknown>,
  index: number,
): RecordRequestRow {
  const recordId = typeof item.recordId === 'string' ? item.recordId.trim() : undefined;
  if (item.operation === 'create' && recordId) {
    throw new MemoryMcpError(
      `items[${index}] cannot combine operation "create" with recordId; use operation "update" or omit operation.`,
      400,
    );
  }
  const operation: 'create' | 'update' =
    item.operation === 'update' ? 'update' : item.operation === 'create' ? 'create' : recordId ? 'update' : 'create';
  if (operation === 'update' && !recordId) {
    throw new MemoryMcpError(`items[${index}] with operation "update" requires recordId.`, 400);
  }

  let removeFields: string[] | undefined;
  if (Array.isArray(item.removeFields)) {
    if (operation !== 'update') {
      throw new MemoryMcpError(`items[${index}].removeFields is only supported when operation is "update".`, 400);
    }
    removeFields = (item.removeFields as string[]).map(f => f.trim()).filter(f => !PROTO_POLLUTION_KEYS.has(f));
  }

  let parent: ParentInput | undefined;
  if (item.parent !== undefined) {
    if (operation === 'update') {
      throw new MemoryMcpError(`items[${index}] cannot combine parent creation with operation "update".`, 400);
    }
    if (item.parentContextId !== undefined) {
      throw new MemoryMcpError(`items[${index}] cannot specify both parent and parentContextId.`, 400);
    }
    const rawParent = item.parent as Record<string, unknown>;
    const parentCtx = typeof rawParent.parentContextId === 'string' ? rawParent.parentContextId.trim() : '';
    parent = {
      ...(typeof rawParent.protocol === 'string'
        ? { protocol: ctx.resolveModuleProtocolUri(rawParent.protocol, entry) }
        : {}),
      path: String(rawParent.path).trim(),
      data: rawParent.data as Record<string, unknown>,
      ...(parentCtx ? { parentContextId: parentCtx } : {}),
    };
  }

  const expectedVersion = typeof item.expectedVersion === 'string' ? item.expectedVersion.trim() : undefined;
  if (expectedVersion && operation !== 'update') {
    throw new MemoryMcpError(`items[${index}].expectedVersion requires an update with recordId.`, 400);
  }

  const fileRequests = Array.isArray(item.fileRequests)
    ? (item.fileRequests as Array<{ field: string; label?: string; accept?: string[] }>).map(req => ({
        field: req.field.trim(),
        ...(req.label ? { label: req.label.trim() } : {}),
        ...(req.accept?.length ? { accept: req.accept.map(a => a.trim()) } : {}),
      }))
    : undefined;

  return {
    protocol: ctx.resolveModuleProtocolUri(String(item.protocol), entry),
    path: typeof item.path === 'string' ? item.path : undefined,
    operation,
    ...(recordId ? { recordId } : {}),
    ...(expectedVersion ? { expectedVersion } : {}),
    ...(removeFields?.length ? { removeFields } : {}),
    ...(fileRequests?.length ? { fileRequests } : {}),
    data: item.data as Record<string, unknown>,
    parentContextId: item.parentContextId,
    ...(parent ? { parent } : {}),
  };
}

export function parseRecordRequestRows(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  args: Record<string, unknown>,
): RecordRequestRow[] {
  const rows = (args.items as Array<Record<string, unknown>>).map((item, index) =>
    parseItemsRow(ctx, entry, item, index),
  );
  if (Buffer.byteLength(JSON.stringify(rows)) > 256000) {
    throw new MemoryMcpError('The record request is too large.', 400);
  }
  return rows;
}

export function validateRowFileAttachments(
  prefix: string,
  targetSchema: CaptureDescriptor['schema'],
  row: RecordRequestRow,
): ValidatedFileAttachments {
  let validatedFileRequests: Array<CaptureFileRequest & { isArray: boolean }> | undefined;
  if (row.fileRequests?.length) {
    const usedFields = new Set<string>();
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
  const cleanFileRequests = validatedFileRequests?.map(({ isArray: _omit, ...rest }) => rest);
  return {
    cleanFileRequests,
    withValidationFileStubs: base => {
      if (!validatedFileRequests?.length) return base;
      const copy: Record<string, unknown> = { ...base };
      for (const reqItem of validatedFileRequests) {
        const stub = { recordId: 'pending-owner-file', moduleUri: FILES_PROTOCOL_URI, modulePath: 'file' };
        copy[reqItem.field] = reqItem.isArray
          ? [...(Array.isArray(copy[reqItem.field]) ? (copy[reqItem.field] as unknown[]) : []), stub]
          : stub;
      }
      return copy;
    },
  };
}

async function readExistingRecordForUpdate(
  ctx: McpServerContext,
  entry: ConnectorRegistrationEntry,
  protocol: string,
  path: string,
  recordId: string,
  parentContextId?: string,
): Promise<ExistingRecordLookup> {
  const workspace = ctx.options.background;
  if (!workspace || !entry.moduleAccess?.[protocol]) {
    return { found: false, permissionMissing: true };
  }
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
    const err = error as { code?: string; status?: number };
    if (err.code === 'NOT_FOUND' || err.status === 404) return { found: false };
    if (isPermissionError(error)) return { found: false, permissionMissing: true };
    throw error;
  }
}

export async function verifyExpectedRecordVersion(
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
