import { DwnInterface } from '@enbox/agent';
import type { Enbox } from '@enbox/api';
import { BriandProtocol, type BrowserMetadata } from '@briand/shared/briand-protocol';
import { canonicalJson, isRecord, protocolPaths, type ProtocolBundle } from '@briand/shared/record-schema';
import {
  compareRecordsByTemporalSort,
  extractRecordTimestampMs,
  matchesTemporalWindow,
  parseTemporalBound,
  type RecordSortOrder,
} from '@briand/shared/record-temporal';
import { matchesSearchQuery } from '@briand/shared/search-match';
import { iterateRecordPage } from '@briand/shared/typed-module';
import { ALL_SERVER_DIRECTORY_BUNDLES } from '../../protocols.js';
import { isCrdtDeltaPath } from '../record-cursor.js';
import {
  MemoryMcpError,
  toMcpRecordDto,
  type McpModuleRecord,
  type McpModuleRecordPageResult,
  type McpModuleRecordPageState,
} from '../server/types.js';

function unwrapCatalogRecordData(raw: unknown): Record<string, unknown> {
  return isRecord(raw) ? (raw as Record<string, unknown>) : { value: raw };
}

function matchesModulePath(recordPath: string, requestedPath: string): boolean {
  const cleanReq = requestedPath.trim();
  if (!cleanReq || cleanReq === '*') return true;
  if (recordPath === cleanReq) return true;
  const singularReq = cleanReq.replace(/s$/i, '');
  if (recordPath === singularReq || `${recordPath}s` === cleanReq) return true;
  return false;
}

async function assertDelegateModuleReadGrants(enbox: Enbox, protocol: string, path: string | undefined): Promise<void> {
  if (
    enbox.delegateDid &&
    !(await hasCurrentModuleGrants(enbox, protocol, path, [DwnInterface.RecordsQuery, DwnInterface.RecordsRead]))
  ) {
    throw new MemoryMcpError('Renew module access in your wallet.', 403, 'REVOKED');
  }
}

export async function resolveCatalogBundleFromEnbox(
  enbox: Enbox,
  protocol: string,
  allowDataCatalog: boolean,
): Promise<ProtocolBundle | undefined> {
  const fromCatalog = ALL_SERVER_DIRECTORY_BUNDLES.find(b => b.definition.module === protocol);
  if (fromCatalog) return fromCatalog;
  if (!allowDataCatalog) return undefined;

  try {
    const page = await enbox.using(BriandProtocol).records.query('catalog', {
      from: enbox.connectedDid,
      pagination: { limit: 50 },
    });
    let inspected = 0;
    for await (const rec of iterateRecordPage(page)) {
      if (++inspected > 1000) return undefined;
      const meta = (await rec.value()) as BrowserMetadata;
      // Current browser catalog stores one bundle per hashed key. Read the
      // earlier imports-array representation too during migration.
      const candidates = Array.isArray(meta?.value) ? meta.value : [meta?.value];
      const found = candidates.find(b => isRecord(b) && b.definition?.module === protocol && isRecord(b.schemas));
      if (found) return found as ProtocolBundle;
    }
  } catch {
    // Ignore if catalog imports not present
  }
  return undefined;
}

/** With `verify: false` only what is known here is checked (a grant exists and is in date); the DWN is not asked about revocation. */
export async function hasCurrentModuleGrants(
  enbox: Enbox,
  module: string,
  modulePath: string | undefined,
  methods: readonly DwnInterface[],
  verify = true,
): Promise<boolean> {
  const delegateDid = enbox.delegateDid;
  if (!delegateDid) return false;
  const { permissions } = enbox.agent;
  try {
    const entries = await Promise.all(
      methods.map(messageType =>
        permissions.getPermissionForRequest({
          connectedDid: enbox.connectedDid,
          delegateDid,
          delegate: true,
          module,
          modulePath,
          messageType,
        }),
      ),
    );
    const grants = new Map(entries.map(({ grant }) => [grant.id, grant]));
    const now = Date.now();
    if (
      [...grants.values()].some(grant => !(Date.parse(grant.dateGranted) <= now && now < Date.parse(grant.dateExpires)))
    ) {
      return false;
    }
    if (!verify) return true;
    const revoked = await Promise.all(
      [...grants.keys()].map(grantRecordId =>
        permissions.isGrantRevoked({ author: delegateDid, target: enbox.connectedDid, grantRecordId, remote: true }),
      ),
    );
    return !revoked.includes(true);
  } catch (error) {
    if (error instanceof Error && error.name === 'PermissionGrantNotFoundError') return false;
    throw error;
  }
}

export async function queryModuleRecordByIdFromEnbox(
  enbox: Enbox,
  protocol: string,
  path: string,
  recordId: string,
  allowDataCatalog: boolean,
  parentContextId?: string,
): Promise<McpModuleRecord | undefined> {
  const bundle = await resolveCatalogBundleFromEnbox(enbox, protocol, allowDataCatalog);
  if (!bundle) return undefined;
  const allPaths = protocolPaths(bundle).filter(p => !isCrdtDeltaPath(protocol, p.path));
  const requestedWildcard = !path || path === '*';
  const pathDesc = requestedWildcard
    ? undefined
    : (allPaths.find(p => p.path === path) ?? allPaths.find(p => matchesModulePath(p.path, path)));
  if (!requestedWildcard && !pathDesc) return undefined;
  const canonicalPath = pathDesc?.path;
  if (pathDesc?.parentPath && !parentContextId) {
    throw new MemoryMcpError('Choose the parent record for this collection.', 400, 'INVALID_PARENT_CONTEXT');
  }
  await assertDelegateModuleReadGrants(enbox, protocol, canonicalPath);

  const readRes = await enbox.dwn.records.read({
    from: enbox.connectedDid,
    filter: {
      recordId,
      module: protocol,
      ...(canonicalPath ? { modulePath: canonicalPath } : {}),
    },
  });
  if (readRes.status.code === 404) return undefined;
  if (readRes.status.code >= 300) {
    if (readRes.status.code === 401 || readRes.status.code === 403) {
      throw Object.assign(new Error(readRes.status.detail || 'Unauthorized'), {
        status: { code: readRes.status.code },
      });
    }
    throw new MemoryMcpError('The DWN could not confirm this read.', 503, 'DWN_UNAVAILABLE');
  }
  const rec = readRes.record;
  if (!rec || rec.rawMessage?.descriptor?.method !== 'Write') return undefined;
  const resolvedPath = String(rec.modulePath ?? canonicalPath ?? '');
  if (!resolvedPath || isCrdtDeltaPath(protocol, resolvedPath)) return undefined;
  if (!allPaths.some(p => p.path === resolvedPath)) return undefined;
  const derivedParent = rec.parentId && rec.contextId ? rec.contextId.split('/').slice(0, -1).join('/') : undefined;
  if (parentContextId && derivedParent !== parentContextId && !rec.contextId?.startsWith(`${parentContextId}/`)) {
    return undefined;
  }
  const raw = rec.dataFormat === 'text/plain' ? { text: await rec.data.text() } : await rec.data.json();
  return {
    id: rec.id,
    protocol,
    path: resolvedPath,
    ...(rec.dataCid ? { dataCid: rec.dataCid } : {}),
    ...(rec.contextId ? { contextId: rec.contextId } : {}),
    ...(derivedParent ? { parentContextId: derivedParent } : {}),
    data: unwrapCatalogRecordData(raw),
    updatedAt: rec.timestamp || rec.dateCreated,
  };
}

async function projectDelegatedModuleRecord(
  enbox: Enbox,
  protocol: string,
  canonicalPath: string,
  rec: {
    id: string;
    dataFormat?: string;
    dataCid?: string;
    contextId?: string;
    parentId?: string;
    timestamp?: string;
    dateCreated: string;
    data: { text(): Promise<string>; json(): Promise<unknown> };
  },
): Promise<McpModuleRecord> {
  const raw = rec.dataFormat === 'text/plain' ? { text: await rec.data.text() } : await rec.data.json();
  let dataCid = typeof rec.dataCid === 'string' && rec.dataCid ? rec.dataCid : undefined;
  if (!dataCid) {
    // When a delegated query row lacks a reliable dataCid, perform an exact read before projection.
    try {
      const exact = await enbox.dwn.records.read({
        from: enbox.connectedDid,
        filter: { recordId: rec.id, module: protocol, modulePath: canonicalPath },
      });
      if (exact.status.code === 200 && exact.record?.dataCid) {
        dataCid = exact.record.dataCid;
      }
    } catch {
      /* Withhold version handle when authoritative revision cannot be verified. */
    }
  }
  return {
    id: rec.id,
    protocol,
    path: canonicalPath,
    ...(dataCid ? { dataCid } : {}),
    ...(rec.contextId ? { contextId: rec.contextId } : {}),
    ...(rec.parentId && rec.contextId ? { parentContextId: rec.contextId.split('/').slice(0, -1).join('/') } : {}),
    data: unwrapCatalogRecordData(raw),
    updatedAt: rec.timestamp || rec.dateCreated,
  };
}

function selectModuleQueryPaths(
  bundle: ProtocolBundle,
  protocol: string,
  path: string,
  parentContextId: string | undefined,
) {
  const allPaths = protocolPaths(bundle).filter(p => p.supported && !p.role && !isCrdtDeltaPath(protocol, p.path));
  const selectedPaths =
    path === '*'
      ? allPaths.filter(p => !p.parentPath)
      : (() => {
          const match = allPaths.find(p => p.path === path) ?? allPaths.find(p => matchesModulePath(p.path, path));
          return match ? [match] : [];
        })();
  if (selectedPaths.some(p => p.parentPath) && !parentContextId) {
    throw new MemoryMcpError('Choose the parent record for this collection.', 400, 'INVALID_PARENT_CONTEXT');
  }
  return selectedPaths;
}

async function queryModulePathPage(
  enbox: Enbox,
  input: {
    protocol: string;
    canonicalPath: string;
    schemaUri?: string;
    parentContextId?: string;
    pageSize: number;
    providerCursor: unknown;
    query: string;
    sinceMs?: number;
    untilMs?: number;
  },
): Promise<{ matches: McpModuleRecord[]; scanned: number; cursor: unknown }> {
  const { protocol, canonicalPath, schemaUri, parentContextId, pageSize, providerCursor, query, sinceMs, untilMs } =
    input;
  const page = await enbox.dwn.records.query({
    from: enbox.connectedDid,
    filter: {
      module: protocol,
      modulePath: canonicalPath,
      ...(parentContextId ? { contextId: parentContextId } : {}),
      ...(schemaUri ? { schema: schemaUri } : {}),
    },
    pagination: { limit: pageSize, ...(providerCursor ? { cursor: providerCursor as any } : {}) },
  });
  if (page.status.code >= 300) {
    if (page.status.code === 401 || page.status.code === 403) {
      throw Object.assign(new Error(page.status.detail || 'Unauthorized'), {
        status: { code: page.status.code },
      });
    }
    throw new MemoryMcpError('The DWN could not confirm this read.', 503, 'DWN_UNAVAILABLE');
  }

  const matches: McpModuleRecord[] = [];
  let scanned = 0;
  for (const rec of page.records ?? []) {
    scanned++;
    const item = await projectDelegatedModuleRecord(enbox, protocol, canonicalPath, rec);
    // Apply the same scrubbed projection before matching/counting.
    const scrubbed = toMcpRecordDto(item);
    const isMatch = !query || matchesSearchQuery(query, [JSON.stringify(scrubbed.data)]);
    const inWindow = matchesTemporalWindow(extractRecordTimestampMs(scrubbed.data, item.updatedAt), sinceMs, untilMs);
    if (isMatch && inWindow) matches.push(item);
  }
  return { matches, scanned, cursor: page.cursor };
}

export interface PaginatedModuleCursorState<TRecord> {
  pathIndex: number;
  providerCursor?: unknown;
  overflow: TRecord[];
  seenProviderCursors?: string[];
}

export async function paginateModuleRecords<
  TPath,
  TRecord extends { id: string; data: Record<string, unknown>; updatedAt?: string },
>(options: {
  paths: readonly TPath[];
  limit: number;
  maxScanRows?: number;
  sort?: RecordSortOrder;
  state?: PaginatedModuleCursorState<TRecord>;
  signal?: AbortSignal;
  fetchPage: (input: {
    path: TPath;
    pathIndex: number;
    pageSize: number;
    providerCursor: unknown;
  }) => Promise<{ matches: TRecord[]; scanned: number; cursor: unknown }>;
  onStalledCursor: () => Error;
  transformResults?: (input: {
    pageRecords: TRecord[];
    overflowQueue: TRecord[];
    collectedForSort: TRecord[];
    sortCollectAll: boolean;
    limit: number;
  }) => Promise<void>;
}): Promise<{
  records: TRecord[];
  hasMore: boolean;
  hitScanBudget: boolean;
  scannedCount: number;
  nextState?: PaginatedModuleCursorState<TRecord> & { seenProviderCursors: string[] };
}> {
  const limit = Math.max(1, Math.min(50, Math.floor(options.limit || 25)));
  const maxScanRows = Math.max(limit, Math.min(options.maxScanRows ?? 500, 1_000));
  let pathIndex = options.state?.pathIndex ?? 0;
  let providerCursor: unknown = options.state?.providerCursor;
  const overflowQueue: TRecord[] = [...(options.state?.overflow ?? [])];
  const seenCursors = new Set<string>(options.state?.seenProviderCursors ?? []);
  const pageRecords: TRecord[] = [];
  let scannedCount = 0;

  while (overflowQueue.length > 0 && pageRecords.length < limit) {
    pageRecords.push(overflowQueue.shift()!);
  }

  let hitScanBudget = false;
  const sortCollectAll = Boolean(options.sort && !options.state);
  const collectedForSort: TRecord[] = [];

  while (
    (sortCollectAll || pageRecords.length < limit) &&
    pathIndex < options.paths.length &&
    scannedCount < maxScanRows
  ) {
    if (options.signal?.aborted) {
      hitScanBudget = true;
      break;
    }
    const page = await options.fetchPage({
      path: options.paths[pathIndex],
      pathIndex,
      pageSize: Math.min(100, Math.max(1, maxScanRows - scannedCount)),
      providerCursor,
    });
    scannedCount += page.scanned;
    for (const item of page.matches) {
      if (sortCollectAll) collectedForSort.push(item);
      else if (pageRecords.length < limit) pageRecords.push(item);
      else overflowQueue.push(item);
    }

    if (page.cursor === undefined || page.cursor === null) {
      pathIndex++;
      providerCursor = undefined;
    } else {
      const key = `${pathIndex}:${canonicalJson(page.cursor)}`;
      if (seenCursors.has(key)) throw options.onStalledCursor();
      seenCursors.add(key);
      providerCursor = page.cursor;
    }
    if (scannedCount >= maxScanRows && (providerCursor !== undefined || pathIndex < options.paths.length)) {
      hitScanBudget = true;
      break;
    }
  }

  await options.transformResults?.({ pageRecords, overflowQueue, collectedForSort, sortCollectAll, limit });

  if (sortCollectAll && options.sort) {
    collectedForSort.sort((a, b) => compareRecordsByTemporalSort(a, b, options.sort!));
    for (const item of collectedForSort) {
      if (pageRecords.length < limit) pageRecords.push(item);
      else overflowQueue.push(item);
    }
  }

  const hasMore = overflowQueue.length > 0 || providerCursor !== undefined || pathIndex < options.paths.length;
  return {
    records: pageRecords,
    hasMore,
    hitScanBudget,
    scannedCount,
    ...(hasMore
      ? {
          nextState: {
            pathIndex,
            ...(providerCursor !== undefined ? { providerCursor } : {}),
            overflow: overflowQueue,
            seenProviderCursors: [...seenCursors].slice(-64),
          },
        }
      : {}),
  };
}

interface ModuleRecordsPageQueryOptions {
  protocol: string;
  path: string;
  allowDataCatalog: boolean;
  parentContextId?: string;
  query?: string;
  since?: string;
  until?: string;
  sort?: RecordSortOrder;
  limit: number;
  state?: McpModuleRecordPageState;
  maxScanRows?: number;
  signal?: AbortSignal;
}

export async function queryModuleRecordsPageFromEnbox(
  enbox: Enbox,
  options: ModuleRecordsPageQueryOptions,
): Promise<McpModuleRecordPageResult> {
  const { protocol, path, allowDataCatalog, parentContextId, signal } = options;
  const query = options.query && options.query !== '*' ? options.query.trim().toLowerCase() : '';
  const sinceBound = parseTemporalBound(options.since, 'start');
  const untilBound = parseTemporalBound(options.until, 'end');
  const sinceMs = sinceBound.ok ? sinceBound.ms : undefined;
  const untilMs = untilBound.ok ? untilBound.ms : undefined;
  const sort = options.sort === 'recent' || options.sort === 'oldest' ? options.sort : undefined;

  const bundle = await resolveCatalogBundleFromEnbox(enbox, protocol, allowDataCatalog);
  const selectedPaths = bundle ? selectModuleQueryPaths(bundle, protocol, path, parentContextId) : [];
  if (!bundle || !selectedPaths.length) {
    return { records: [], hasMore: false, coverage: 'complete', scannedCount: 0 };
  }

  // Always re-verify active grants before returning or querying.
  const initialPathIndex = options.state?.pathIndex ?? 0;
  await assertDelegateModuleReadGrants(
    enbox,
    protocol,
    selectedPaths[Math.min(initialPathIndex, selectedPaths.length - 1)]?.path,
  );

  const page = await paginateModuleRecords({
    paths: selectedPaths,
    limit: options.limit,
    maxScanRows: options.maxScanRows,
    sort,
    state: options.state,
    signal,
    fetchPage: async ({ path: pathDesc, pathIndex, pageSize, providerCursor }) => {
      if (pathIndex > initialPathIndex) {
        await assertDelegateModuleReadGrants(enbox, protocol, pathDesc.path);
      }
      return queryModulePathPage(enbox, {
        protocol,
        canonicalPath: pathDesc.path,
        schemaUri: pathDesc.schemaUri,
        parentContextId,
        pageSize,
        providerCursor,
        query,
        sinceMs,
        untilMs,
      });
    },
    onStalledCursor: () =>
      new MemoryMcpError('Record listing cursor did not advance. Restart from the first page.', 400, 'INVALID_CURSOR'),
  });

  return {
    records: page.records,
    hasMore: page.hasMore,
    coverage: page.hasMore || page.hitScanBudget ? 'partial' : 'complete',
    scannedCount: page.scannedCount,
    ...(page.nextState ? { nextState: page.nextState } : {}),
  };
}
