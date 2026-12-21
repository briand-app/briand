import { prepareForwardCompatiblePatch } from './record-normalize';

export type RecordPath = { path: string; parentPath?: string; parentModule?: string; immutable: boolean };
export type PreviewRow = {
  id: string;
  data: Record<string, any>;
  dataCid: string;
  contextId?: string;
  parentContextId?: string;
  createdAt: string;
  updatedAt: string;
};
export type PreviewFixtures = Record<string, PreviewRow[]>;

const BASE32_LOWER_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function encodeBase32Lower(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_LOWER_ALPHABET[(value >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_LOWER_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Generate a valid random base32lower CIDv1 (dag-cbor + sha2-256, `bafyrei...`) for demo mutations. */
export function randomRecordCid(): string {
  const cidBytes = new Uint8Array(36);
  cidBytes[0] = 0x01; // CIDv1
  cidBytes[1] = 0x71; // dag-cbor
  cidBytes[2] = 0x12; // sha2-256
  cidBytes[3] = 0x20; // 32 bytes
  crypto.getRandomValues(cidBytes.subarray(4));
  return 'b' + encodeBase32Lower(cidBytes);
}

export function createParent(path: RecordPath, value: unknown): string | undefined {
  if (!path.parentPath) {
    if (value !== undefined) throw new Error('This record does not have a parent.');
    return undefined;
  }
  if (typeof value !== 'string' || !value || value.length > 600 || value.split('/').some(part => !part)) {
    throw new Error('Choose a parent record for this item.');
  }
  return value;
}

export function previewRows(
  fixtures: PreviewFixtures,
  module: string,
  path: RecordPath,
  parent?: unknown,
  parents?: unknown[],
) {
  if (parents !== undefined) {
    if (parent !== undefined || !Array.isArray(parents)) throw new Error('Choose a parent record for this item.');
    if (!path.parentPath) throw new Error('This record does not have a parent.');
    if (parents.length === 0) return { records: [] };
    const allowed = new Set<string>(parents.map(item => createParent(path, item)!));
    const rows = fixtures[`${module}#${path.path}`] ?? [];
    return {
      records: rows
        .filter(row => row.parentContextId !== undefined && allowed.has(row.parentContextId))
        .map(row => structuredClone(row)),
    };
  }
  if (path.parentPath && parent === undefined) return { records: [] };
  const parentContextId = createParent(path, parent);
  const rows = fixtures[`${module}#${path.path}`] ?? [];
  return { records: rows.filter(row => row.parentContextId === parentContextId).map(row => structuredClone(row)) };
}

export type PreviewWrite = {
  module: string;
  path: string;
  data: Record<string, unknown>;
  parentContextId?: string;
  recordId?: string;
  expectedDataCid?: string;
  schema?: Record<string, unknown>;
  schemas?: Record<string, Record<string, unknown>>;
};

export function writePreviewRecord(
  fixtures: PreviewFixtures,
  method: 'records.create' | 'records.update',
  path: RecordPath,
  args: PreviewWrite,
) {
  const rows = (fixtures[`${args.module}#${path.path}`] ??= []);
  const now = new Date().toISOString();
  if (method === 'records.update') {
    if (path.immutable) throw new Error('This record cannot be edited.');
    const index = rows.findIndex(item => item.id === args.recordId);
    const row = index >= 0 ? rows[index] : undefined;
    if (!row) throw new Error('Record not found.');
    if (args.expectedDataCid && row.dataCid !== args.expectedDataCid) {
      throw new Error('This record changed. Refresh before editing it.');
    }
    const nextData = args.schema
      ? prepareForwardCompatiblePatch(row.data, args.data, args.schema, args.schemas, { mode: 'replace', nowIso: now })
          .toWrite
      : structuredClone(args.data);
    rows[index] = { ...row, data: structuredClone(nextData), dataCid: randomRecordCid(), updatedAt: now };
    return { saved: true, recordId: row.id, contextId: row.contextId, demo: true };
  }
  const parentContextId = createParent(path, args.parentContextId);
  if (
    path.parentPath &&
    !fixtures[`${path.parentModule ?? args.module}#${path.parentPath}`]?.some(row => row.contextId === parentContextId)
  ) {
    throw new Error('The parent record is unavailable.');
  }
  const recordId = randomRecordCid();
  const contextId = parentContextId ? `${parentContextId}/${recordId}` : recordId;
  rows.push({
    id: recordId,
    data: structuredClone(args.data),
    dataCid: randomRecordCid(),
    contextId,
    parentContextId,
    createdAt: now,
    updatedAt: now,
  });
  return { saved: true, recordId, contextId, demo: true };
}

export function deletePreviewRecord(
  fixtures: PreviewFixtures,
  module: string,
  path: RecordPath,
  recordId: string,
  prune = false,
): { deleted: boolean; recordId: string; demo: true } {
  const key = `${module}#${path.path}`;
  const rows = fixtures[key] ?? [];
  const index = rows.findIndex(item => item.id === recordId);
  if (index < 0) throw new Error('Record not found.');
  const [removed] = rows.splice(index, 1);
  if (prune && removed?.contextId) {
    const prefix = `${removed.contextId}/`;
    for (const [otherKey, otherRows] of Object.entries(fixtures)) {
      fixtures[otherKey] = otherRows.filter(
        row =>
          row.contextId !== removed.contextId &&
          !row.contextId?.startsWith(prefix) &&
          !row.parentContextId?.startsWith(removed.contextId!),
      );
    }
  }
  return { deleted: true, recordId, demo: true };
}
