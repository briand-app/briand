import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { moduleDirectory, moduleFingerprintSource, type DirectoryModule } from '@briand/shared/module-directory';
import { canonicalJson, isRecord, type ProtocolBundle } from '@briand/shared/record-schema';
import { APPS_PROTOCOL_URI, WORKSPACE_PROTOCOL_URI, type CapturePolicy } from '@briand/shared/workspace-protocol';
import { JobExecutionError, JobWaitError, type JobExecutionContext } from '../background-job-runner.js';
import { asData, hash, type CaptureHost, type Listing } from './types.js';

/** Lists the Inbox and Apps pages read, kept in memory per owner (see CaptureService.listed). */
const LISTED_PATHS = new Set([
  `${WORKSPACE_PROTOCOL_URI} review`,
  `${WORKSPACE_PROTOCOL_URI} receipt`,
  `${APPS_PROTOCOL_URI} app`,
]);
const LIST_REVALIDATE_MS = 5 * 60_000;
const MAX_LISTINGS = 2_000;

const listingId = (owner: string, module: string, path: string) => `${owner}\n${module}\n${path}`;
const listingDigest = (listing: Listing) =>
  [...listing.rows.values()]
    .map(row => `${row.id}:${row.dataCid}`)
    .sort()
    .join(',');

export class CaptureListingStore {
  private readonly listings = new Map<string, Listing>();
  private readonly loading = new Map<string, { generation: number; promise: Promise<Listing> }>();
  /** Monotonic invalidation generations so in-flight reads started before invalidation never write stale rows back. */
  private nextGeneration = 1;
  private readonly ownerInvalidatedGen = new Map<string, number>();
  private readonly keyInvalidatedGen = new Map<string, number>();
  /** Writes made while a list was being read from the wallet, applied over what that read returns. */
  private readonly patches = new Map<string, Array<{ at: number; generation: number; row: BackgroundDataRecord }>>();

  constructor(
    private readonly loadRecords: (owner: string, module: string, path: string) => Promise<BackgroundDataRecord[]>,
    private readonly onListingChange?: (owner: string, module: string, path: string) => void,
  ) {}

  private currentGeneration(owner: string, id: string): number {
    return Math.max(this.ownerInvalidatedGen.get(owner) ?? 0, this.keyInvalidatedGen.get(id) ?? 0);
  }

  /**
   * The records of a list the Inbox or Apps page shows (reviews, receipts, apps), from memory.
   * The first read loads it from the wallet; Briand's own writes update it in place, and a read
   * after five minutes is served at once while the wallet is checked again in the background,
   * in case another device changed it. Never used for decisions a job makes.
   */
  async listed(owner: string, module: string, path: string): Promise<BackgroundDataRecord[]> {
    const id = listingId(owner, module, path);
    let listing = this.listings.get(id);
    if (!listing) listing = await this.loadListing(owner, module, path);
    else {
      // Most recently used last, so the least used lists are the ones dropped.
      this.listings.delete(id);
      this.listings.set(id, listing);
      const gen = this.currentGeneration(owner, id);
      const activeLoad = this.loading.get(id);
      if (Date.now() - listing.loadedAt > LIST_REVALIDATE_MS && (!activeLoad || activeLoad.generation !== gen)) {
        const before = listingDigest(listing);
        void this.loadListing(owner, module, path).then(
          next => {
            if (this.currentGeneration(owner, id) === gen && listingDigest(next) !== before) {
              this.onListingChange?.(owner, module, path);
            }
          },
          () => undefined,
        );
      }
    }
    return [...listing.rows.values()];
  }

  /** A list already in memory, for pushing it to open tabs without touching the wallet. */
  cachedListing(owner: string, module: string, path: string): BackgroundDataRecord[] | undefined {
    const listing = this.listings.get(listingId(owner, module, path));
    return listing && [...listing.rows.values()];
  }

  /** Clears cached UI listings for an owner (optionally restricted to one module path). */
  invalidateListing(owner: string, module?: string, path?: string): void {
    const gen = this.nextGeneration++;
    if (module && path) {
      const id = listingId(owner, module, path);
      this.keyInvalidatedGen.set(id, gen);
      this.listings.delete(id);
      this.patches.delete(id);
      this.loading.delete(id);
      return;
    }
    this.ownerInvalidatedGen.set(owner, gen);
    const prefix = `${owner}\n`;
    for (const key of this.listings.keys()) {
      if (key.startsWith(prefix)) this.listings.delete(key);
    }
    for (const key of this.patches.keys()) {
      if (key.startsWith(prefix)) this.patches.delete(key);
    }
    for (const key of this.loading.keys()) {
      if (key.startsWith(prefix)) this.loading.delete(key);
    }
  }

  patchListing(owner: string, row: BackgroundDataRecord): void {
    const id = listingId(owner, row.module, row.path);
    if (!LISTED_PATHS.has(`${row.module} ${row.path}`)) return;
    this.listings.get(id)?.rows.set(row.id, row);
    const activeLoad = this.loading.get(id);
    const gen = this.currentGeneration(owner, id);
    if (activeLoad && activeLoad.generation === gen) {
      const prev = this.patches.get(id) ?? [];
      this.patches.set(id, [...prev.slice(-199), { at: Date.now(), generation: gen, row }]);
    }
    this.onListingChange?.(owner, row.module, row.path);
  }

  private loadListing(owner: string, module: string, path: string): Promise<Listing> {
    const id = listingId(owner, module, path);
    const genAtStart = this.currentGeneration(owner, id);
    const running = this.loading.get(id);
    if (running && running.generation === genAtStart) return running.promise;
    const startedAt = Date.now();
    const entry: { generation: number; promise: Promise<Listing> } = {
      generation: genAtStart,
      promise: Promise.resolve({ rows: new Map(), loadedAt: 0 }),
    };
    const load = this.loadRecords(owner, module, path)
      .then(
        rows => {
          const listing: Listing = { rows: new Map(rows.map(row => [row.id, row])), loadedAt: Date.now() };
          // If invalidateListing() ran while this fetch was in flight, never write stale pre-invalidation rows back.
          if (this.currentGeneration(owner, id) !== genAtStart) {
            return this.listings.get(id) ?? listing;
          }
          const recent = (this.patches.get(id) ?? []).filter(
            patch => patch.generation === genAtStart && patch.at >= startedAt - 1000,
          );
          for (const patch of recent) listing.rows.set(patch.row.id, patch.row);
          this.patches.delete(id);
          this.listings.delete(id);
          this.listings.set(id, listing);
          while (this.listings.size > MAX_LISTINGS) this.listings.delete(this.listings.keys().next().value!);
          return listing;
        },
        error => {
          if (this.currentGeneration(owner, id) === genAtStart) this.patches.delete(id);
          throw error;
        },
      )
      .finally(() => {
        if (this.loading.get(id) === entry) this.loading.delete(id);
      });
    entry.promise = load;
    this.loading.set(id, entry);
    return load;
  }
}

function retainNewestListingRows(
  rows: BackgroundDataRecord[],
  maxRecords: number,
  path: string,
): BackgroundDataRecord[] {
  if (rows.length <= maxRecords) return rows;
  const isActionableReview = (row: BackgroundDataRecord) => {
    if (path !== 'review') return false;
    const status = (row.data as { status?: unknown })?.status;
    return status === 'pending' || status === 'approved';
  };
  const tsOf = (row: BackgroundDataRecord) => {
    const data = row.data as { updatedAt?: unknown; createdAt?: unknown };
    return (
      (typeof data.updatedAt === 'string' && data.updatedAt) ||
      (typeof data.createdAt === 'string' && data.createdAt) ||
      row.updatedAt ||
      row.createdAt ||
      ''
    );
  };
  return [...rows]
    .sort((a, b) => {
      const aAct = isActionableReview(a) ? 1 : 0;
      const bAct = isActionableReview(b) ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      return tsOf(b).localeCompare(tsOf(a)) || b.id.localeCompare(a.id);
    })
    .slice(0, maxRecords);
}

export async function queryRecords(
  host: CaptureHost,
  owner: string,
  module: string,
  path: string,
  context?: JobExecutionContext,
  tags?: Record<string, string>,
  parentContextId?: string,
  options?: { maxRecords?: number; truncate?: boolean },
): Promise<BackgroundDataRecord[]> {
  let all: BackgroundDataRecord[] = [];
  const seen = new Set<string>();
  const maxRecords = options?.maxRecords ?? 10_000;
  const maxScan = options?.truncate ? Math.max(maxRecords, 10_000) : maxRecords;
  let scanned = 0;
  let truncated = false;
  let cursor: unknown;
  do {
    const page = await host.options.data(
      owner,
      {
        operation: 'query',
        module,
        path,
        limit: 100,
        ...(parentContextId ? { parentContextId } : {}),
        ...(cursor ? { cursor } : {}),
        ...(tags ? { tags } : {}),
      },
      context,
    );
    const pageRows = page.records ?? [];
    scanned += pageRows.length;
    all.push(...pageRows);
    if (options?.truncate && all.length > maxRecords * 2) {
      all = retainNewestListingRows(all, maxRecords, path);
      truncated = true;
    }
    cursor = page.cursor;
    if (cursor) {
      const key = canonicalJson(cursor);
      if (seen.has(key) || scanned >= maxScan) {
        if (options?.truncate) {
          truncated = true;
          break;
        }
        throw new JobExecutionError(
          'INCOMPLETE_DWN_QUERY',
          'Record coverage is incomplete. Capture will retry before making changes.',
        );
      }
      seen.add(key);
    }
  } while (cursor);
  if (all.length > maxRecords) {
    all = options?.truncate ? retainNewestListingRows(all, maxRecords, path) : all.slice(0, maxRecords);
    if (options?.truncate) truncated = true;
  }
  if (truncated) {
    console.warn(
      JSON.stringify({
        event: 'capture_listing_truncated',
        module,
        path,
        count: all.length,
        scanned,
      }),
    );
  }
  return all;
}

/**
 * Direct authoritative exact-ID read for update/delete preparation so large (>10,000 row)
 * collections do not require a full scan when the caller already names a specific recordId.
 * Falls back to a recordId-filtered query for mocked test transports that only implement `query`.
 */
export async function readRecordById(
  host: CaptureHost,
  owner: string,
  module: string,
  path: string,
  recordId: string,
  context?: JobExecutionContext,
  parentContextId?: string,
): Promise<BackgroundDataRecord | undefined> {
  try {
    const direct = await host.options.data(
      owner,
      {
        operation: 'read-record',
        module,
        path,
        recordId,
        ...(parentContextId ? { parentContextId } : {}),
      },
      context,
    );
    if (direct.record) return direct.record;
    if (Array.isArray(direct.records)) return direct.records.find(r => r.id === recordId);
    // Confirm via empty direct read result when `read-record` was handled authoritatively.
    if (direct && typeof direct === 'object' && !('ready' in direct)) return undefined;
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (
      code &&
      [
        'BACKGROUND_PERMISSION_REQUIRED',
        'NO_DELEGATED_SESSION',
        'REVOKED',
        'DWN_UNAVAILABLE',
        'JOB_LEASE_LOST',
        'BACKGROUND_PATH_UNSUPPORTED',
      ].includes(code)
    ) {
      throw error;
    }
    // Fall through to recordId-filtered query for mock data providers that only handle `query`.
  }
  const queried = await host.options.data(
    owner,
    {
      operation: 'query',
      module,
      path,
      recordId,
      limit: 1,
      ...(parentContextId ? { parentContextId } : {}),
    },
    context,
  );
  return (queried.records ?? []).find(r => r.id === recordId);
}

export async function loadDirectory(
  host: CaptureHost,
  owner: string,
  context?: JobExecutionContext,
): Promise<DirectoryModule[]> {
  const records = await host.records(owner, BRIAND_PROTOCOL_URI, 'catalog', context);
  const imported: ProtocolBundle[] = [];
  for (const record of records) {
    const values = Array.isArray(record.data.value) ? record.data.value : [record.data.value];
    for (const value of values)
      if (
        isRecord(value) &&
        isRecord(value.definition) &&
        typeof value.definition.module === 'string' &&
        isRecord(value.schemas)
      )
        imported.push(value as unknown as ProtocolBundle);
  }
  return moduleDirectory(imported);
}

export async function upsertWorkspaceRecord(
  host: CaptureHost,
  owner: string,
  path: string,
  key: string,
  data: Record<string, unknown>,
  operationId: string,
  context?: JobExecutionContext,
  known?: BackgroundDataRecord | null,
): Promise<string> {
  return host.upsertModule(owner, WORKSPACE_PROTOCOL_URI, path, key, data, operationId, context, known);
}

/**
 * `known` is the record a caller has just read by this key (`BackgroundDataRecord`), or `null`
 * when the caller already queried this key and confirmed no record exists yet — saving a
 * redundant pre-write DWN query. Omit (`undefined`) to look up existing rows automatically.
 */
export async function upsertModuleRecord(
  host: CaptureHost,
  listings: CaptureListingStore,
  owner: string,
  module: string,
  path: string,
  key: string,
  data: Record<string, unknown>,
  operationId: string,
  context?: JobExecutionContext,
  known?: BackgroundDataRecord | null,
): Promise<string> {
  const tags = { key: hash(key) };
  let existing: BackgroundDataRecord | undefined;
  if (known !== undefined) {
    existing = known ?? undefined;
  } else {
    const matches = await host.records(owner, module, path, context, tags);
    if (matches.length > 1)
      throw new JobExecutionError('METADATA_CONFLICT', 'Conflicting workspace records require review.', false);
    existing = matches[0];
  }
  if (existing && canonicalJson(existing.data) === canonicalJson(data)) return existing.id;
  const result = await host.options.data(
    owner,
    {
      operation: 'commit',
      module,
      path,
      operationId,
      data,
      tags,
      ...(existing ? { recordId: existing.id, expectedDataCid: existing.dataCid } : {}),
    },
    context,
  );
  if (!result.committed || !result.recordId)
    throw new JobExecutionError('UNCONFIRMED_DWN_WRITE', 'The DWN did not confirm the workspace change.');
  const now = new Date().toISOString();
  listings.patchListing(owner, {
    id: result.recordId,
    module,
    path,
    data,
    dataCid: result.dataCid ?? existing?.dataCid ?? '',
    contextId: existing?.contextId ?? result.recordId,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  });
  return result.recordId;
}

export async function loadPolicies(
  host: CaptureHost,
  owner: string,
  context?: JobExecutionContext,
): Promise<CapturePolicy[]> {
  return (await host.records(owner, WORKSPACE_PROTOCOL_URI, 'policy', context)).map(
    record => record.data as unknown as CapturePolicy,
  );
}

export async function setCapturePolicy(
  host: CaptureHost,
  owner: string,
  module: string,
  mode: CapturePolicy['mode'],
  requestId: string,
): Promise<CapturePolicy> {
  if (!['requested', 'automatic', 'review', 'disabled'].includes(mode))
    throw new JobExecutionError(
      'INVALID_CAPTURE_POLICY',
      'Choose saving on request, automatic saving, review, or disabled.',
      false,
    );
  const selected = (await host.directory(owner)).find(item => item.bundle.definition.module === module);
  if (!selected) throw new JobExecutionError('MODULE_NOT_FOUND', 'Choose a module from the directory.', false);
  const status = await host.options.data(owner, { operation: 'status' });
  if (!status.modules?.includes(module) && mode !== 'disabled')
    throw new JobWaitError(
      'waiting_permission',
      'BACKGROUND_PERMISSION_REQUIRED',
      'Authorize background access to this module in your wallet.',
    );
  const moduleFingerprint = hash(moduleFingerprintSource(selected.bundle));
  const existing = (await host.policies(owner)).find(policy => policy.module === module);
  if (existing?.mode === mode && existing.moduleFingerprint === moduleFingerprint) return existing;
  const policy: CapturePolicy = {
    schemaVersion: 1,
    module,
    mode,
    moduleFingerprint,
    updatedAt: new Date().toISOString(),
  };
  await host.upsert(owner, 'policy', module, asData(policy), `policy:${requestId}`);
  return policy;
}
