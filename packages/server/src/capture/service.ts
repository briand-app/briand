import type { BackgroundDataRecord } from '@briand/shared/background-data';
import type { DirectoryModule } from '@briand/shared/module-directory';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import type { CaptureFileLink, CapturePolicy, CaptureReceipt, CaptureReview } from '@briand/shared/workspace-protocol';
import type { JobExecutionContext, JobOutcome } from '../background-job-runner.js';
import { validateRecordLinks, validateRecordReferences } from './links.js';
import {
  CaptureListingStore,
  loadDirectory,
  loadPolicies,
  queryRecords,
  readRecordById,
  setCapturePolicy,
  upsertModuleRecord,
  upsertWorkspaceRecord,
} from './listings.js';
import { decideReview, getReceiptDetail, listReceipts, listReviews, undoCapture } from './reviews-receipts.js';
import { runCapture } from './run.js';
import type { CaptureHost, CaptureRunOptions, CaptureServiceOptions } from './types.js';

/** Shared by site and MCP. No LLM-facing tool can change the user's save policy. */
export class CaptureService {
  private readonly listings: CaptureListingStore;
  private readonly host: CaptureHost;

  constructor(private readonly options: CaptureServiceOptions) {
    this.listings = new CaptureListingStore(
      (owner, module, path) =>
        this.records(owner, module, path, undefined, undefined, undefined, { maxRecords: 2000, truncate: true }),
      options.onListingChange,
    );
    this.host = {
      options: this.options,
      listed: (owner, module, path) => this.listed(owner, module, path),
      records: (owner, module, path, context, tags, parentContextId, opts) =>
        this.records(owner, module, path, context, tags, parentContextId, opts),
      readRecordById: (owner, module, path, recordId, context, parentContextId) =>
        this.readRecordById(owner, module, path, recordId, context, parentContextId),
      directory: (owner, context) => this.directory(owner, context),
      upsert: (owner, path, key, data, operationId, context, known) =>
        this.upsert(owner, path, key, data, operationId, context, known),
      upsertModule: (owner, module, path, key, data, operationId, context, known) =>
        this.upsertModule(owner, module, path, key, data, operationId, context, known),
      policies: (owner, context) => this.policies(owner, context),
    };
  }

  /**
   * The records of a list the Inbox or Apps page shows (reviews, receipts, apps), from memory.
   * The first read loads it from the wallet; Briand's own writes update it in place, and a read
   * after five minutes is served at once while the wallet is checked again in the background,
   * in case another device changed it. Never used for decisions a job makes.
   */
  listed(owner: string, module: string, path: string): Promise<BackgroundDataRecord[]> {
    return this.listings.listed(owner, module, path);
  }

  /** A list already in memory, for pushing it to open tabs without touching the wallet. */
  cachedListing(owner: string, module: string, path: string): BackgroundDataRecord[] | undefined {
    return this.listings.cachedListing(owner, module, path);
  }

  /** Clears cached UI listings for an owner (optionally restricted to one module path). */
  invalidateListing(owner: string, module?: string, path?: string): void {
    this.listings.invalidateListing(owner, module, path);
  }

  records(
    owner: string,
    module: string,
    path: string,
    context?: JobExecutionContext,
    tags?: Record<string, string>,
    parentContextId?: string,
    options?: { maxRecords?: number; truncate?: boolean },
  ): Promise<BackgroundDataRecord[]> {
    return queryRecords(this.host, owner, module, path, context, tags, parentContextId, options);
  }

  /**
   * Direct authoritative exact-ID read for update/delete preparation so large (>10,000 row)
   * collections do not require a full scan when the caller already names a specific recordId.
   * Falls back to a recordId-filtered query for mocked test transports that only implement `query`.
   */
  readRecordById(
    owner: string,
    module: string,
    path: string,
    recordId: string,
    context?: JobExecutionContext,
    parentContextId?: string,
  ): Promise<BackgroundDataRecord | undefined> {
    return readRecordById(this.host, owner, module, path, recordId, context, parentContextId);
  }

  directory(owner: string, context?: JobExecutionContext): Promise<DirectoryModule[]> {
    return loadDirectory(this.host, owner, context);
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
    return upsertWorkspaceRecord(this.host, owner, path, key, data, operationId, context, known);
  }

  /**
   * `known` is the record a caller has just read by this key (`BackgroundDataRecord`), or `null`
   * when the caller already queried this key and confirmed no record exists yet — saving a
   * redundant pre-write DWN query. Omit (`undefined`) to look up existing rows automatically.
   */
  upsertModule(
    owner: string,
    module: string,
    path: string,
    key: string,
    data: Record<string, unknown>,
    operationId: string,
    context?: JobExecutionContext,
    known?: BackgroundDataRecord | null,
  ): Promise<string> {
    return upsertModuleRecord(this.host, this.listings, owner, module, path, key, data, operationId, context, known);
  }

  policies(owner: string, context?: JobExecutionContext): Promise<CapturePolicy[]> {
    return loadPolicies(this.host, owner, context);
  }

  setPolicy(owner: string, module: string, mode: CapturePolicy['mode'], requestId: string): Promise<CapturePolicy> {
    return setCapturePolicy(this.host, owner, module, mode, requestId);
  }

  reviews(owner: string): Promise<Array<CaptureReview & { id: string }>> {
    return listReviews(this.host, owner);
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
      this.host,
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

  receipts(owner: string): Promise<Array<CaptureReceipt & { id: string }>> {
    return listReceipts(this.host, owner);
  }

  /**
   * Resolves a single capture receipt by exact operationId (including receipts older than
   * the latest 30 shown in Inbox) along with a live comparison against the current DWN record.
   */
  receiptDetail(owner: string, operationId: string) {
    return getReceiptDetail(this.host, owner, operationId);
  }

  undo(raw: unknown, context: JobExecutionContext): Promise<JobOutcome> {
    return undoCapture(this.host, raw, context);
  }

  /**
   * Verifies owner-local horizontal RecordReference links in O(1) via `dwn.records.read`
   * (works uniformly for JSON collections and binary `files/v1` records; skips cross-tenant
   * references and unauthorized target modules).
   */
  validateRecordReferences(
    owner: string,
    data: Record<string, unknown>,
    authorizedModules: readonly string[],
    context: JobExecutionContext,
  ): Promise<Array<{ path: string; message: string }>> {
    return validateRecordReferences(this.host, owner, data, authorizedModules, context);
  }

  /**
   * Public pre-check for compiled `$comment: "briand-ref:<targetType>.<targetField>"` links
   * and owner-local horizontal Enbox `RecordReference` links (used by chat `records_save`
   * before staging reviews so broken links return straight to the model instead of reaching the owner).
   */
  validateRecordLinks(
    owner: string,
    bundle: ProtocolBundle,
    pathName: string,
    schema: unknown,
    data: Record<string, unknown>,
    context: JobExecutionContext,
    batchSiblings?: readonly Record<string, unknown>[],
    authorizedModules?: readonly string[],
  ): Promise<Array<{ path: string; message: string }>> {
    return validateRecordLinks(
      this.host,
      owner,
      bundle,
      pathName,
      schema,
      data,
      context,
      batchSiblings,
      authorizedModules,
    );
  }

  run(raw: unknown, context: JobExecutionContext, options: CaptureRunOptions = {}): Promise<JobOutcome> {
    return runCapture(this.host, raw, context, options);
  }
}
