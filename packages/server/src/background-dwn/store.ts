import type { DatabaseSync } from 'node:sqlite';
import { DwnResponseError, type Enbox } from '@enbox/api';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { SESSION_PROTOCOL_URI } from '@briand/shared/session-protocol';
import { readSessionSnapshotsFromEnbox } from '../mcp/session-reader.js';
import { openSecureSqliteDatabase } from '../sqlite.js';
import {
  handleWriteAttachment,
  handleWriteOrPromoteFile,
  readAttachment,
  readPortableFile,
} from './attachments-files.js';
import { handleWriteNotebook, readNotebookPage } from './notebook.js';
import {
  assertNotForgotten,
  forgetOutboxSources,
  initBackgroundDwnSchema,
  writeBinaryRecord as writeBinaryRecordToOutbox,
} from './outbox.js';
import { handleModuleOperation } from './records.js';
import { BackgroundDwnError, remoteError, type BackgroundDwnStoreOptions, type OutboxContext } from './types.js';

/** Per-account worker outbox. A signed, encrypted RecordsWrite is durably saved
 * BEFORE it is sent; retries replay that exact record instead of minting a new
 * ID. Remote read-back, including after an ambiguous timeout, establishes the
 * commit receipt. No simulated accepted response can mark a write complete. */
export class BackgroundDwnStore {
  private readonly db: DatabaseSync;
  private readonly inFlight = new Map<string, Promise<BackgroundDataResult>>();
  private readonly importedDefinitions = new WeakMap<Enbox, Set<string>>();
  private readonly ctx: OutboxContext;

  constructor(private readonly options: BackgroundDwnStoreOptions) {
    this.db = openSecureSqliteDatabase(options.path, { synchronous: 'FULL', foreignKeys: false, secureDelete: false });
    initBackgroundDwnSchema(this.db);
    this.ctx = {
      db: this.db,
      importedDefinitions: this.importedDefinitions,
      resolveBundle: (module, enbox) => this.options.resolveBundle(module, enbox),
      runSingleFlight: (key, fn) => this.runSingleFlight(key, fn),
    };
  }

  /** `timing.sessionMs` receives how long validating the wallet session took, apart from the operation itself. */
  async execute(
    op: BackgroundDataOperation,
    assertActive: () => void = () => {},
    timing?: { sessionMs?: number },
  ): Promise<BackgroundDataResult> {
    const outerActive = assertActive;
    assertActive = () => {
      outerActive();
      assertNotForgotten(this.db, op);
    };
    assertActive();
    // The DWN refuses a revoked or expired permission on the request itself, so nothing is asked of it first:
    // asking before every request took most of each request's time and told us nothing the reply does not.
    // Only `check-access`, whose whole purpose is to ask, asks. A write also confirms its own grant just before
    // it is sent (`currentWriteGrant`), because a message signed before a revocation would still be admitted.
    const asked = op.operation === 'check-access';
    const acquire = async (verify: boolean) => {
      const acquiring = Date.now();
      const session = await this.options.acquire(op, verify).finally(() => {
        if (timing) timing.sessionMs = (timing.sessionMs ?? 0) + Date.now() - acquiring;
      });
      if (session.enbox.connectedDid !== this.options.ownerDid || !session.enbox.delegateDid) {
        throw new BackgroundDwnError('Background session belongs to a different owner.', 'WRONG_BACKGROUND_OWNER', 403);
      }
      return session;
    };
    const session = await acquire(asked);
    const normalizeError = (err: unknown): unknown =>
      err instanceof DwnResponseError ? remoteError(err.status.code) : err;
    try {
      return await this.perform(op, assertActive, session.enbox, session.allowedModules);
    } catch (rawError) {
      const error = normalizeError(rawError);
      if (asked || !(error instanceof BackgroundDwnError) || !(error as { refused?: boolean }).refused) throw error;
      // Refused. Now ask, which finds a session that still stands (the worker remembers which one was refused and
      // passes over it from here on). The operation is then made again on that session: a read always, a write
      // when the refusal came before anything was sent. When no session stands, the DWN's refusal is the answer.
      const standing = await acquire(true).catch(() => undefined);
      const unsent = Boolean((error as { unsent?: boolean }).unsent);
      if (
        !standing ||
        !(
          op.operation === 'query' ||
          op.operation === 'exists' ||
          op.operation === 'read-record' ||
          op.operation === 'attachment' ||
          op.operation === 'read-file' ||
          op.operation === 'notebook-read' ||
          op.operation === 'session-snapshots' ||
          unsent
        )
      ) {
        throw error;
      }
      try {
        return await this.perform(op, assertActive, standing.enbox, standing.allowedModules);
      } catch (retryError) {
        throw normalizeError(retryError);
      }
    }
  }

  private async perform(
    op: BackgroundDataOperation,
    assertActive: () => void,
    enbox: Enbox,
    allowedModules: readonly string[],
  ): Promise<BackgroundDataResult> {
    switch (op.operation) {
      case 'status':
        return { ready: true, modules: [...allowedModules] };
      case 'attachment':
        return readAttachment(enbox, op, allowedModules);
      case 'write-attachment':
        return handleWriteAttachment(this.ctx, enbox, op, assertActive, allowedModules);
      case 'write-file':
      case 'promote-attachment-to-file':
        return handleWriteOrPromoteFile(this.ctx, enbox, op, assertActive, allowedModules);
      case 'read-file':
        return readPortableFile(enbox, op, allowedModules);
      case 'notebook-read':
        return readNotebookPage(enbox, op, allowedModules);
      case 'notebook-write':
        return handleWriteNotebook(this.ctx, enbox, op, assertActive, allowedModules);
      case 'session-snapshots': {
        if (!allowedModules.includes(SESSION_PROTOCOL_URI)) {
          throw new BackgroundDwnError(
            'Authorize session access in your wallet to read conversation history.',
            'BACKGROUND_PERMISSION_REQUIRED',
            403,
          );
        }
        const { snapshots, crdtAuthorized } = await readSessionSnapshotsFromEnbox(enbox, op.conversationIds);
        if (!crdtAuthorized) {
          throw remoteError(403);
        }
        return { sessionSnapshots: snapshots };
      }
      default:
        return handleModuleOperation(this.ctx, enbox, op, assertActive, allowedModules);
    }
  }

  private async runSingleFlight(key: string, fn: () => Promise<BackgroundDataResult>): Promise<BackgroundDataResult> {
    // Different payloads with a reused key are checked again after the first
    // operation finishes, never coalesced silently into its result.
    while (this.inFlight.has(key)) {
      await this.inFlight.get(key)!.catch(() => {});
    }
    const promise = fn();
    this.inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
    }
  }

  forget(recordIds: readonly string[], jobIds: readonly string[]): void {
    forgetOutboxSources(this.db, recordIds, jobIds);
  }

  /**
   * Verified encrypted binary write helper shared by `files/v1` (`file/content`) and
   * `notebook/v1` (`notebook/page/delta`), backed by the SQLite outbox for idempotent retries.
   */
  writeBinaryRecord(
    enbox: Enbox,
    bundle: ProtocolBundle,
    input: {
      module: string;
      path: string;
      operationId: string;
      bytes: Buffer;
      dataFormat: string;
      parentContextId?: string;
      messageTimestamp?: string;
      sourceJobId?: string;
    },
    assertActive: () => void,
  ): Promise<{ recordId: string; dataCid: string }> {
    return writeBinaryRecordToOutbox(this.ctx, enbox, bundle, input, assertActive);
  }

  close(): void {
    this.db.close();
  }
}
