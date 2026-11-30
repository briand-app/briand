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

export function previewRows(fixtures: PreviewFixtures, module: string, path: RecordPath, parent?: unknown, parents?: unknown[]) {
  if (parents !== undefined) {
    if (parent !== undefined || !Array.isArray(parents)) throw new Error('Choose a parent record for this item.');
    if (!path.parentPath) throw new Error('This record does not have a parent.');
    if (parents.length === 0) return { records: [] };
    const allowed = new Set<string>(parents.map(item => createParent(path, item)!));
    const rows = fixtures[`${module}#${path.path}`] ?? [];
    return { records: rows.filter(row => row.parentContextId !== undefined && allowed.has(row.parentContextId)).map(row => structuredClone(row)) };
  }
  if (path.parentPath && parent === undefined) return { records: [] };
  const parentContextId = createParent(path, parent);
  const rows = fixtures[`${module}#${path.path}`] ?? [];
  return { records: rows.filter(row => row.parentContextId === parentContextId).map(row => structuredClone(row)) };
}

export type PreviewWrite = {
  module: string; path: string; data: Record<string, unknown>;
  parentContextId?: string; recordId?: string; expectedDataCid?: string;
};

export function writePreviewRecord(fixtures: PreviewFixtures, method: 'records.create' | 'records.update', path: RecordPath, args: PreviewWrite) {
  const rows = fixtures[`${args.module}#${path.path}`] ??= [];
  const now = new Date().toISOString();
  if (method === 'records.update') {
    if (path.immutable) throw new Error('This record cannot be edited.');
    const index = rows.findIndex(item => item.id === args.recordId);
    const row = index >= 0 ? rows[index] : undefined;
    if (!row) throw new Error('Record not found.');
    if (row.dataCid !== args.expectedDataCid) throw new Error('This record changed. Refresh before editing it.');
    rows[index] = { ...row, data: structuredClone(args.data), dataCid: crypto.randomUUID(), updatedAt: now };
    return { saved: true, recordId: row.id, contextId: row.contextId, demo: true };
  }
  const parentContextId = createParent(path, args.parentContextId);
  if (path.parentPath && !fixtures[`${path.parentModule ?? args.module}#${path.parentPath}`]?.some(row => row.contextId === parentContextId)) {
    throw new Error('The parent record is unavailable.');
  }
  const recordId = crypto.randomUUID();
  const contextId = parentContextId ? `${parentContextId}/${recordId}` : recordId;
  rows.push({ id: recordId, data: structuredClone(args.data), dataCid: crypto.randomUUID(), contextId, parentContextId, createdAt: now, updatedAt: now });
  return { saved: true, recordId, contextId, demo: true };
}
