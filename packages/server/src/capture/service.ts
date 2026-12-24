import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { moduleDirectory, moduleFingerprintSource, type DirectoryModule } from '@briand/shared/module-directory';
import { canonicalJson, isRecord, type ProtocolBundle } from '@briand/shared/record-schema';
import {
  APPS_PROTOCOL_URI,
  WORKSPACE_PROTOCOL_URI,
  type CaptureFileLink,
  type CapturePolicy,
  type CaptureReceipt,
  type CaptureReview,
} from '@briand/shared/workspace-protocol';
import {
  JobExecutionError,
  JobWaitError,
  type JobExecutionContext,
  type JobOutcome,
} from '../background-job-runner.js';
import { decideReview, getReceiptDetail, undoCapture } from './reviews-receipts.js';
import { runCapture } from './run.js';
import { asData, hash, type CaptureRunOptions, type CaptureServiceOptions } from './types.js';

/** Lists the Inbox and Apps pages read, kept in memory per owner (see CaptureService.listed). */
const LISTED_PATHS = new Set([
  `${WORKSPACE_PROTOCOL_URI} review`,
  `${WORKSPACE_PROTOCOL_URI} receipt`,
  `${APPS_PROTOCOL_URI} app`,
]);
const LIST_REVALIDATE_MS = 5 * 60_000;
const MAX_LISTINGS = 2_000;

interface Listing {
  rows: Map<string, BackgroundDataRecord>;
  loadedAt: number;
}

const listingId = (owner: string, module: string, path: string) => `${owner}\n${module}\n${path}`;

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

/** Shared by site and MCP. No LLM-facing tool can change the user's save policy. */
export class CaptureService {
  private readonly listings = new Map<string, Listing>();
  private readonly loading = new Map<string, { promise: Promise<Listing>; dirty?: boolean }>();

  constructor(readonly options: CaptureServiceOptions) {}

  private loadListing(owner: string, module: string, path: string): Promise<Listing> {
    const id = listingId(owner, module, path);
    const existing = this.loading.get(id);
    if (existing) return existing.promise;
    const entry: { promise: Promise<Listing>; dirty?: boolean } = { promise: undefined! };
    entry.promise = this.records(owner, module, path, undefined, undefined, undefined, {
      maxRecords: 2000,
      truncate: true,
    }).then(
      rows => {
        const listing: Listing = { rows: new Map(rows.map(row => [row.id, row])), loadedAt: Date.now() };
        if (entry.dirty) return this.loadListing(owner, module, path);
        if (this.loading.get(id) !== entry) return this.listings.get(id) ?? listing;
        this.loading.delete(id);
        this.listings.delete(id);
        this.listings.set(id, listing);
        while (this.listings.size > MAX_LISTINGS) this.listings.delete(this.listings.keys().next().value!);
        return listing;
      },
      error => {
        if (this.loading.get(id) === entry) this.loading.delete(id);
        throw error;
      },
    );
    this.loading.set(id, entry);
    return entry.promise;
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
      this.listings.delete(id);
      this.listings.set(id, listing);
      if (Date.now() - listing.loadedAt > LIST_REVALIDATE_MS && !this.loading.has(id)) {
        void this.loadListing(owner, module, path).catch(() => undefined);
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
    if (module && path) {
      const id = listingId(owner, module, path);
      this.listings.delete(id);
      this.loading.delete(id);
      return;
    }
    const prefix = `${owner}\n`;
    for (const key of this.listings.keys()) if (key.startsWith(prefix)) this.listings.delete(key);
    for (const key of this.loading.keys()) if (key.startsWith(prefix)) this.loading.delete(key);
  }

  async records(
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
      const page = await this.options.data(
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
      console.warn(JSON.stringify({ event: 'capture_listing_truncated', module, path, count: all.length, scanned }));
    }
    return all;
  }

  /**
   * Direct authoritative exact-ID read for update/delete preparation so large (>10,000 row)
   * collections do not require a full scan when the caller already names a specific recordId.
   * Falls back to a recordId-filtered query for mocked test transports that only implement `query`.
   */
  async readRecordById(
    owner: string,
    module: string,
    path: string | undefined,
    recordId: string,
    context?: JobExecutionContext,
    parentContextId?: string,
    fallbackPaths?: readonly string[],
  ): Promise<BackgroundDataRecord | undefined> {
    try {
      const direct = await this.options.data(
        owner,
        {
          operation: 'read-record',
          module,
          ...(path ? { path } : {}),
          recordId,
          ...(parentContextId ? { parentContextId } : {}),
        },
        context,
      );
      if (direct.record) return direct.record;
      if (Array.isArray(direct.records)) return direct.records.find(r => r.id === recordId);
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
    }
    for (const queryPath of path ? [path] : (fallbackPaths ?? [])) {
      const queried = await this.options.data(
        owner,
        {
          operation: 'query',
          module,
          path: queryPath,
          recordId,
          limit: 1,
          ...(parentContextId ? { parentContextId } : {}),
        },
        context,
      );
      const match = (queried.records ?? []).find(r => r.id === recordId);
      if (match) return match;
    }
    return undefined;
  }

  async directory(owner: string, context?: JobExecutionContext): Promise<DirectoryModule[]> {
    const records = await this.records(owner, BRIAND_PROTOCOL_URI, 'catalog', context);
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

  upsert(
    owner: string,
    path: string,
    key: string,
    data: Record<string, unknown>,
    operationId: string,
    context?: JobExecutionContext,
    known?: BackgroundDataRecord | null,
  ): Promise<string> {
    return this.upsertModule(owner, WORKSPACE_PROTOCOL_URI, path, key, data, operationId, context, known);
  }

  /**
   * `known` is the record a caller has just read by this key (`BackgroundDataRecord`), or `null`
   * when the caller already queried this key and confirmed no record exists yet — saving a
   * redundant pre-write DWN query. Omit (`undefined`) to look up existing rows automatically.
   */
  async upsertModule(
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
      const matches = await this.records(owner, module, path, context, tags);
      if (matches.length > 1)
        throw new JobExecutionError('METADATA_CONFLICT', 'Conflicting workspace records require review.', false);
      existing = matches[0];
    }
    if (existing && canonicalJson(existing.data) === canonicalJson(data)) return existing.id;
    const result = await this.options.data(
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
    if (LISTED_PATHS.has(`${module} ${path}`)) {
      const now = new Date().toISOString();
      const id = listingId(owner, module, path);
      this.listings.get(id)?.rows.set(result.recordId, {
        id: result.recordId,
        module,
        path,
        data,
        dataCid: result.dataCid ?? existing?.dataCid ?? '',
        contextId: existing?.contextId ?? result.recordId,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      const inflight = this.loading.get(id);
      if (inflight) {
        inflight.dirty = true;
        this.loading.delete(id);
      }
      this.options.onListingChange?.(owner, module, path);
    }
    return result.recordId;
  }

  async policies(owner: string, context?: JobExecutionContext): Promise<CapturePolicy[]> {
    return (await this.records(owner, WORKSPACE_PROTOCOL_URI, 'policy', context)).map(
      record => record.data as unknown as CapturePolicy,
    );
  }

  async setPolicy(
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
    const selected = (await this.directory(owner)).find(item => item.bundle.definition.module === module);
    if (!selected) throw new JobExecutionError('MODULE_NOT_FOUND', 'Choose a module from the directory.', false);
    const status = await this.options.data(owner, { operation: 'status' });
    if (!status.modules?.includes(module) && mode !== 'disabled')
      throw new JobWaitError(
        'waiting_permission',
        'BACKGROUND_PERMISSION_REQUIRED',
        'Authorize background access to this module in your wallet.',
      );
    const moduleFingerprint = hash(moduleFingerprintSource(selected.bundle));
    const existing = (await this.policies(owner)).find(policy => policy.module === module);
    if (existing?.mode === mode && existing.moduleFingerprint === moduleFingerprint) return existing;
    const policy: CapturePolicy = {
      schemaVersion: 1,
      module,
      mode,
      moduleFingerprint,
      updatedAt: new Date().toISOString(),
    };
    await this.upsert(owner, 'policy', module, asData(policy), `policy:${requestId}`);
    return policy;
  }

  async reviews(owner: string): Promise<Array<CaptureReview & { id: string }>> {
    return (await this.listed(owner, WORKSPACE_PROTOCOL_URI, 'review')).map(record => ({
      ...(record.data as unknown as CaptureReview),
      id: record.id,
    }));
  }

  decideReview(
    owner: string,
    reviewId: string,
    decision: 'approved' | 'dismissed',
    requestId: string,
    editedData?: Record<string, unknown>,
    selectedRecordId?: string,
    selectedParentContextId?: string,
    attachedFileLinks?: CaptureFileLink[],
    keepOriginalFiles?: boolean,
  ): Promise<CaptureReview> {
    return decideReview(
      this,
      owner,
      reviewId,
      decision,
      requestId,
      editedData,
      selectedRecordId,
      selectedParentContextId,
      attachedFileLinks,
      keepOriginalFiles,
    );
  }

  async receipts(owner: string): Promise<Array<CaptureReceipt & { id: string }>> {
    return (await this.listed(owner, WORKSPACE_PROTOCOL_URI, 'receipt'))
      .map(record => ({ ...(record.data as unknown as CaptureReceipt), id: record.id }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * Resolves a single capture receipt by exact operationId (including receipts older than
   * the latest 30 shown in Inbox) along with a live comparison against the current DWN record.
   */
  receiptDetail(owner: string, operationId: string) {
    return getReceiptDetail(this, owner, operationId);
  }

  undo(raw: unknown, context: JobExecutionContext): Promise<JobOutcome> {
    return undoCapture(this, raw, context);
  }

  run(raw: unknown, context: JobExecutionContext, options: CaptureRunOptions = {}): Promise<JobOutcome> {
    return runCapture(this, raw, context, options);
  }
}
