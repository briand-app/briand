import { createHash, randomBytes } from 'node:crypto';
import { Cid } from '@enbox/dwn-sdk-js';
import type { AppArtifact, AppBuildPackage } from '@briand/shared/app-artifacts';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import { getBackgroundDataOperationMeta } from '@briand/shared/background-data';
import { canonicalJson } from '@briand/shared/record-schema';
import type { BackgroundDwnExecuteHooks } from './background-dwn/types.js';
import { BackgroundJobLedger, type LedgerStateChangeListener } from './background-jobs.js';
import { BackgroundJobRunner, type JobDiagnosticEvent } from './background-job-runner.js';
import type { CheckpointOutboxState } from './confidential-contracts.js';
import { ConfidentialSecurityError } from './confidential-contracts.js';
import type { MicroAppArtifactStore } from './microapp-artifacts.js';

export interface ConfidentialCoordinatorOptions {
  /** Strictly bound to ONE owner DID established by the verified delegate. */
  ownerDid: string;
  /** Executes the DWN operation against the RAM-only `BackgroundDwnStore`. */
  executeDwn: (
    op: BackgroundDataOperation,
    assertActive: () => void,
    hooks?: BackgroundDwnExecuteHooks,
  ) => Promise<BackgroundDataResult>;
  /** True when `executeDwn` invokes `hooks.onBeforeSend` with real encrypted `recordId`/`dataCid`. */
  supportsPreparedCheckpoint?: boolean;
  /** Persists a credential-free `checkpoint_ct` before any DWN write executes. */
  onBeforeDwnWrite?: (checkpoint: CheckpointOutboxState) => Promise<void>;
  /** Clears `checkpoint_ct` after the DWN confirms the write. */
  onDwnWriteConfirmed?: (operationId: string, jobId: string) => Promise<void>;
  /** Optional allowlisted non-fatal warning callback for checkpoint clear errors. */
  onCheckpointWarning?: (code: string) => void;
  /** Propagates forgotten record/job IDs to `BackgroundDwnStore.forget`. */
  onForgetSources?: (recordIds: readonly string[], jobIds: readonly string[]) => Promise<void> | void;
  /** Optional non-sensitive diagnostic hook (codes/stages/status only). */
  onJobDiagnostic?: (event: JobDiagnosticEvent) => void;
  /** Optional observer for durable workspace state changes (`routines`, `briefings`, `dream`, `notification-prefs`). */
  onStateChange?: LedgerStateChangeListener;
  /** Optional clock provider for the in-RAM job ledger. */
  now?: () => number;
  /** Optional ephemeral key for in-RAM job ledger sealing (destroyed on zeroize). */
  ledgerSecret?: Buffer;
  /** Optional poll interval for the in-RAM job runner (ms). */
  pollMs?: number;
  /** Optional sandboxed in-RAM microapp artifact store for confidential builds & screenshots. */
  artifactStore?: MicroAppArtifactStore;
}

/**
 * In-RAM single-tenant coordinator passed to `BackgroundWorkspace` inside a GCP Intel TDX guest.
 *
 * Replaces `CloudCoordinator` inside the measured VM:
 * - Zero disk/R2/BRST01/BRST02 snapshots (`:memory:` SQLite only).
 * - Zero gateway HTTP calls, zero `CloudflareContainerProvisioner`, zero `/internal/worker/*`.
 * - Strictly enforces single-tenant `ownerDid` binding.
 * - Hooks credential-free `checkpoint_ct` persistence before writes and clears on confirm.
 */
export class ConfidentialWorkerCoordinator {
  readonly ownerDid: string;
  readonly jobs: BackgroundJobLedger;
  readonly jobRunner: BackgroundJobRunner;
  private readonly ledgerSecret: Buffer;
  private readonly jobWriteChains = new Map<string, Promise<void>>();
  private readonly inFlightOperations = new Set<string>();
  private closed = false;

  constructor(private readonly options: ConfidentialCoordinatorOptions) {
    if (!options.ownerDid || !options.ownerDid.startsWith('did:')) {
      throw new ConfidentialSecurityError('Confidential coordinator requires a valid ownerDid.', 'INVALID_OWNER', 400);
    }
    this.ownerDid = options.ownerDid;
    this.ledgerSecret = options.ledgerSecret ? Buffer.from(options.ledgerSecret) : randomBytes(32);
    this.jobs = new BackgroundJobLedger({
      path: ':memory:',
      secret: this.ledgerSecret,
      now: options.now,
      onStateChange: options.onStateChange,
    });
    this.jobRunner = new BackgroundJobRunner(this.jobs, {
      pollMs: options.pollMs ?? 150,
      onDiagnostic: options.onJobDiagnostic,
    });
  }

  async ready(): Promise<void> {
    if (this.closed) {
      throw new ConfidentialSecurityError('Confidential coordinator is closed.', 'COORDINATOR_CLOSED', 409);
    }
  }

  private assertOwner(ownerDid: string): void {
    if (ownerDid !== this.ownerDid) {
      throw new ConfidentialSecurityError(
        'Cross-account access refused inside single-tenant TDX worker.',
        'WRONG_OWNER',
        403,
      );
    }
  }

  isOperationInFlight(operationId: string): boolean {
    return this.inFlightOperations.has(operationId);
  }

  private async withJobWriteLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.jobWriteChains.get(jobId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    this.jobWriteChains.set(jobId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.jobWriteChains.get(jobId) === tail) {
        this.jobWriteChains.delete(jobId);
      }
    }
  }

  async executeBackgroundData(
    ownerDid: string,
    request: BackgroundDataOperation,
    context?: { signal?: AbortSignal; assertActive?: () => void; expiresAt?: () => number },
  ): Promise<BackgroundDataResult> {
    if (this.closed) {
      throw new ConfidentialSecurityError('Confidential coordinator is closed.', 'COORDINATOR_CLOSED', 409);
    }
    this.assertOwner(ownerDid);
    const now = this.options.now ?? Date.now;
    const assertActive = () => {
      context?.signal?.throwIfAborted();
      context?.assertActive?.();
      if (context?.expiresAt && now() >= context.expiresAt()) {
        throw new ConfidentialSecurityError('Job lease expired.', 'JOB_LEASE_LOST', 409);
      }
    };
    assertActive();

    const meta = getBackgroundDataOperationMeta(request);
    const isMutating = meta.kind === 'write' || meta.kind === 'delete';
    const operationId =
      ('operationId' in request && typeof request.operationId === 'string' && request.operationId) ||
      `${request.sourceJobId ?? 'op'}-${randomBytes(8).toString('hex')}`;
    const rawJobId = request.sourceJobId;
    const jobId =
      rawJobId && /^[a-zA-Z0-9_-]{8,96}$/.test(rawJobId)
        ? rawJobId
        : `direct_${createHash('sha256').update(operationId).digest('hex').slice(0, 16)}`;

    const preparedCheckpoints: Array<{ operationId: string; jobId: string }> = [];
    const clearCheckpointsBestEffort = async (entries: ReadonlyArray<{ operationId: string; jobId: string }>) => {
      if (!this.options.onDwnWriteConfirmed) return;
      for (const cp of entries) {
        try {
          await this.options.onDwnWriteConfirmed(cp.operationId, cp.jobId);
        } catch {
          this.options.onCheckpointWarning?.('CHECKPOINT_CLEAR_FAILED');
        }
      }
    };

    const runOperation = async (): Promise<BackgroundDataResult> => {
      const trackedInFlightOps: string[] = [];
      try {
        assertActive();
        if (isMutating && this.options.onBeforeDwnWrite && !this.options.supportsPreparedCheckpoint) {
          const moduleUri = 'module' in request && typeof request.module === 'string' ? request.module : '';
          const pathVal = 'path' in request && typeof request.path === 'string' ? request.path : '';
          const recordId = 'recordId' in request && typeof request.recordId === 'string' ? request.recordId : '';
          const expectedCid =
            'expectedDataCid' in request && typeof request.expectedDataCid === 'string'
              ? request.expectedDataCid
              : null;
          const digest = createHash('sha256').update(canonicalJson(request)).digest('hex');
          const targetDataCid =
            meta.kind === 'write' && 'data' in request && request.data !== undefined
              ? await Cid.computeDagPbCidFromBytes(Buffer.from(JSON.stringify(request.data)))
              : '';
          this.inFlightOperations.add(operationId);
          trackedInFlightOps.push(operationId);
          await this.options.onBeforeDwnWrite({
            operationId,
            jobId,
            kind: meta.kind === 'delete' ? 'delete' : 'write',
            module: moduleUri,
            path: pathVal,
            recordId,
            expectedDataCid: expectedCid,
            targetDataCid,
            digest,
            createdAt: new Date(now()).toISOString(),
          });
          preparedCheckpoints.push({ operationId, jobId });
          try {
            assertActive();
          } catch (err) {
            await clearCheckpointsBestEffort(preparedCheckpoints);
            throw err;
          }
        }

        const hooks: BackgroundDwnExecuteHooks | undefined =
          this.options.supportsPreparedCheckpoint && this.options.onBeforeDwnWrite
            ? {
                onBeforeSend: async cp => {
                  const resolvedJobId =
                    cp.sourceJobId && /^[a-zA-Z0-9_-]{8,96}$/.test(cp.sourceJobId) ? cp.sourceJobId : jobId;
                  this.inFlightOperations.add(cp.operationId);
                  trackedInFlightOps.push(cp.operationId);
                  preparedCheckpoints.push({ operationId: cp.operationId, jobId: resolvedJobId });
                  await this.options.onBeforeDwnWrite!({
                    operationId: cp.operationId,
                    jobId: resolvedJobId,
                    kind: cp.kind,
                    module: cp.module,
                    path: cp.path,
                    recordId: cp.recordId,
                    expectedDataCid: cp.expectedDataCid,
                    targetDataCid: cp.targetDataCid,
                    digest: cp.digest,
                    createdAt: new Date(now()).toISOString(),
                  });
                },
              }
            : undefined;

        let result: BackgroundDataResult;
        try {
          result = await this.options.executeDwn(request, assertActive, hooks);
        } catch (err) {
          if (isMutating && preparedCheckpoints.length > 0 && (err as { unsent?: unknown })?.unsent === true) {
            await clearCheckpointsBestEffort(preparedCheckpoints);
          }
          throw err;
        }

        if (isMutating && preparedCheckpoints.length > 0) {
          await clearCheckpointsBestEffort(preparedCheckpoints);
        }
        return result;
      } finally {
        for (const opId of trackedInFlightOps) {
          this.inFlightOperations.delete(opId);
        }
      }
    };

    return isMutating ? this.withJobWriteLock(jobId, runOperation) : runOperation();
  }

  async appArtifact(
    ownerDid?: string,
    request?:
      | { operation: 'build'; package: AppBuildPackage; versionId?: string; expectedDigest?: string }
      | { operation: 'read'; appId: string; versionId: string },
    signal?: AbortSignal,
  ): Promise<AppArtifact> {
    if (this.closed) {
      throw new ConfidentialSecurityError('Worker coordinator is closed.', 'WORKER_CLOSING', 503);
    }
    if (!this.options.artifactStore || !ownerDid || !request) {
      throw new ConfidentialSecurityError(
        'Personal app builds are not yet available in Private Briand.',
        'CONFIDENTIAL_MICROAPP_BUILD_UNAVAILABLE',
        501,
      );
    }
    this.assertOwner(ownerDid);
    if (request.operation === 'build') {
      return this.options.artifactStore.build(request.package, {
        signal,
        ...(request.versionId ? { cacheVersionId: request.versionId } : {}),
        ...(request.expectedDigest ? { expectedDigest: request.expectedDigest } : {}),
      });
    }
    return this.options.artifactStore.read(request.appId, request.versionId);
  }

  async deleteAppArtifact(ownerDid?: string, appId?: string): Promise<void> {
    if (this.closed) {
      throw new ConfidentialSecurityError('Worker coordinator is closed.', 'WORKER_CLOSING', 503);
    }
    if (!this.options.artifactStore || !ownerDid || !appId) {
      throw new ConfidentialSecurityError(
        'Personal app builds are not yet available in Private Briand.',
        'CONFIDENTIAL_MICROAPP_BUILD_UNAVAILABLE',
        501,
      );
    }
    this.assertOwner(ownerDid);
    await this.options.artifactStore.deleteApp(appId);
  }

  async stopRunner(): Promise<void> {
    await this.jobRunner.close();
  }

  async storeMachineDelegatedSession(): Promise<{ ok: true }> {
    throw new ConfidentialSecurityError(
      'External gateway delegated-session push is disabled inside the TDX worker.',
      'GATEWAY_PUSH_DISABLED',
      403,
    );
  }

  async evictMachineDelegatedSession(): Promise<{ ok: true }> {
    return { ok: true };
  }

  async suspendMachine(): Promise<{ ok: true }> {
    return { ok: true };
  }

  async purgeOwner(
    ownerDid: string,
    input?: { recordIds?: readonly string[]; conversationIds?: readonly string[] },
  ): Promise<{ ok: true; forgottenCount: number; forgottenJobIds: string[] }> {
    this.assertOwner(ownerDid);
    const cleanRecordIds = [...new Set((input?.recordIds ?? []).filter(Boolean))];
    const cleanConvIds = [...new Set((input?.conversationIds ?? []).filter(Boolean))];
    if (cleanRecordIds.length > 0 || cleanConvIds.length > 0) {
      const jobIds = this.jobs.forgetSources(ownerDid, [...cleanRecordIds, ...cleanConvIds]);
      for (const id of jobIds) {
        this.jobRunner.cancel(ownerDid, id);
      }
      await this.options.onForgetSources?.(cleanRecordIds, jobIds);
      return { ok: true, forgottenCount: jobIds.length, forgottenJobIds: jobIds };
    }
    const allJobIds = this.jobs.list(ownerDid, { limit: 10_000 }).map(job => job.id);
    const forgottenJobIds = allJobIds.length ? this.jobs.forgetSources(ownerDid, allJobIds) : [];
    for (const id of allJobIds) {
      this.jobRunner.cancel(ownerDid, id);
    }
    const combinedIds = [...new Set([...allJobIds, ...forgottenJobIds])];
    await this.options.onForgetSources?.([], combinedIds);
    return { ok: true, forgottenCount: combinedIds.length, forgottenJobIds: combinedIds };
  }

  getRunnableJobCount(): number {
    return this.jobs
      .list(this.ownerDid, { activeOnly: true, limit: 1_000 })
      .filter(job => job.status === 'queued' || job.status === 'running').length;
  }

  hasActiveJobs(): boolean {
    return this.getRunnableJobCount() > 0;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.inFlightOperations.clear();
    await this.jobRunner.close();
    try {
      this.jobs.close();
    } catch {
      /* ignore close errors */
    }
    this.ledgerSecret.fill(0);
  }
}
