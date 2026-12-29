import type { DwnInterface } from '@enbox/agent';
import type { Enbox } from '@enbox/api';
import { BriandPrivateProtocol } from '@briand/shared/briand-private-protocol';
import { BriandProtocol, type BrowserMetadata } from '@briand/shared/briand-protocol';
import { canonicalJson, isRecord, type ProtocolBundle } from '@briand/shared/record-schema';
import { compareRecordsByTemporalSort, type RecordSortOrder } from '@briand/shared/record-temporal';
import { iterateRecordPage } from '@briand/shared/typed-module';
import { ALL_SERVER_DIRECTORY_BUNDLES } from '../../protocols.js';

export async function resolveCatalogBundleFromEnbox(
  enbox: Enbox,
  protocol: string,
  allowDataCatalog: boolean,
  options?: { confidential?: boolean },
): Promise<ProtocolBundle | undefined> {
  const fromCatalog = ALL_SERVER_DIRECTORY_BUNDLES.find(b => b.definition.module === protocol);
  if (fromCatalog) return fromCatalog;
  if (!allowDataCatalog) return undefined;

  try {
    const page = options?.confidential
      ? await enbox.using(BriandPrivateProtocol).records.query('catalog', {
          from: enbox.connectedDid,
          pagination: { limit: 50 },
        })
      : await enbox.using(BriandProtocol).records.query('catalog', {
          from: enbox.connectedDid,
          pagination: { limit: 50 },
        });
    let inspected = 0;
    for await (const rec of iterateRecordPage(page)) {
      if (++inspected > 1000) return undefined;
      const meta = (await rec.value()) as BrowserMetadata;
      const candidates = Array.isArray(meta?.value) ? meta.value : [meta?.value];
      const found = candidates.find(b => isRecord(b) && b.definition?.module === protocol && isRecord(b.schemas));
      if (found) return found as ProtocolBundle;
    }
  } catch {
    // Ignore if catalog imports not present
  }

  // Fallback for custom (including `published: false`) modules installed on the owner's DWN
  // that aren't mirrored in the catalog record (e.g. during unattended Key Locker wakes).
  try {
    const queried = await enbox.dwn.modules.query({
      from: enbox.connectedDid,
      filter: { module: protocol },
    });
    const matched = queried.modules?.find(m => m.definition?.module === protocol);
    if (matched?.definition) {
      return {
        id: protocol,
        label: protocol,
        description: '',
        definition: matched.definition,
        schemas: {},
        source: 'imported',
      };
    }
  } catch {
    // Ignore if module query is unavailable or unauthorized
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
