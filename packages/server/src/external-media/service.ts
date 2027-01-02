import { formatMeteringErrorMessage } from '@briand/shared/account-overview';
import { createHash } from 'node:crypto';
import {
  MAX_ASSISTANT_ATTACHMENTS,
  MAX_ATTACHMENTS_TOTAL_BYTES,
  MAX_BACKGROUND_ATTACHMENT_BYTES,
  MAX_BACKGROUND_VIDEO_ATTACHMENT_BYTES,
  sanitizeAssistantAttachmentRefs,
  sniffImageMimeType,
  sniffVideoMimeType,
  type AttachmentRef,
} from '@briand/shared/attachments';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import {
  isValidMediaPurchaseId,
  MAX_ACTIVE_MEDIA_ORDERS,
  MAX_MEDIA_RECONCILE_CANDIDATES,
  sanitizeMediaFilename,
  type ActiveMediaPointer,
  type ExternalImageResolution,
  type ExternalMediaAspectRatio,
  type ExternalMediaKind,
  type ExternalMediaQuote,
  type ExternalVideoDurationSeconds,
  type ExternalVideoResolution,
  type MediaOrderFailureCode,
  type MessageMediaOrder,
  type PendingMediaDecision,
  type VisibleMediaReconcileCandidate,
} from '@briand/shared/external-media';
import { isRecord } from '@briand/shared/record-schema';
import {
  JobExecutionError,
  JobWaitError,
  type JobExecutionContext,
  type JobOutcome,
} from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { collectAssistantReplyMetadata, nextAnswerCreatedAt, writeChatRecord } from '../chat/conversation.js';
import type { ChatCheckpoint } from '../chat/types.js';
import { TurnError } from '../http-error.js';
import type { InferenceResult } from '../inference.js';
import type { SafetyChecker } from '../safety-classifier.js';
import { formatMediaStatusCopy, patchMediaResultOntoMessage, type MediaMessagePatchUpdate } from './message-patch.js';
import {
  ExternalMediaProxyError,
  type AckImageDeliveryResult,
  type ExternalMediaProxy,
  type StoredProxyMediaPurchase,
} from './proxy-client.js';

const DEFAULT_POLL_BACKOFF_MS: readonly number[] = [10_000, 15_000, 20_000, 30_000];
const DEFAULT_CONTENT_NOT_READY_BACKOFF_MS: readonly number[] = [2_000, 4_000, 8_000, 15_000];
const DEFAULT_MAX_CONTENT_NOT_READY_RETRIES = 6;
const DEFAULT_RECONCILE_INTERVAL_MS = 60_000;

function isResumablePermissionWaitError(error: unknown): boolean {
  if (error instanceof JobWaitError) return true;
  const code = (error as { code?: string } | undefined)?.code;
  const status = (error as { status?: number } | undefined)?.status;
  return (
    [
      'NO_DELEGATED_SESSION',
      'REVOKED',
      'BACKGROUND_PERMISSION_REQUIRED',
      'BACKGROUND_MODULE_OUTDATED',
      'BACKGROUND_ENCRYPTION_REQUIRED',
    ].includes(code ?? '') ||
    status === 401 ||
    status === 403
  );
}

function makeMediaAnswer(content: string, model: string): InferenceResult {
  return {
    content,
    reasoningDetails: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    model,
    durationMs: 0,
    generationIds: [],
    finishReason: 'stop',
    toolRuns: [],
    sources: [],
  };
}

export function externalMediaOperationId(purchaseId: string): string {
  return `generated-media:${purchaseId}`;
}

export function externalMediaUploadId(purchaseId: string): string {
  return `bg-${createHash('sha256').update(externalMediaOperationId(purchaseId), 'utf8').digest('hex').slice(0, 32)}`;
}

export function normalizeFilenameWithMime(filename: string, kind: ExternalMediaKind, mimeType: string): string {
  const extByMime: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
  };
  const ext = extByMime[mimeType];
  if (!ext) return sanitizeMediaFilename(filename, kind);
  return sanitizeMediaFilename(filename, kind, ext);
}

export interface ActiveMediaPointerStore {
  hasHydratedMedia(): boolean;
  listActiveMedia(): ActiveMediaPointer[];
  commitActiveMedia(
    mutator: (current: readonly ActiveMediaPointer[]) => ActiveMediaPointer[],
    timeoutMs?: number,
  ): Promise<ActiveMediaPointer[]>;
}

export class InMemoryActiveMediaPointerStore implements ActiveMediaPointerStore {
  private pointers: ActiveMediaPointer[] = [];
  private hydrated = true;
  private chain: Promise<void> = Promise.resolve();

  constructor(options?: { hydrated?: boolean; initial?: readonly ActiveMediaPointer[] }) {
    if (options?.hydrated !== undefined) this.hydrated = options.hydrated;
    if (options?.initial) this.pointers = options.initial.map(p => ({ ...p }));
  }

  setHydrated(hydrated: boolean): void {
    this.hydrated = hydrated;
  }

  hasHydratedMedia(): boolean {
    return this.hydrated;
  }

  listActiveMedia(): ActiveMediaPointer[] {
    return this.pointers.map(p => ({ ...p }));
  }

  async commitActiveMedia(
    mutator: (current: readonly ActiveMediaPointer[]) => ActiveMediaPointer[],
  ): Promise<ActiveMediaPointer[]> {
    let result: ActiveMediaPointer[] = [];
    const run = this.chain.then(() => {
      const next = mutator(this.listActiveMedia());
      if (next.length > MAX_ACTIVE_MEDIA_ORDERS) {
        throw Object.assign(
          new TurnError(
            429,
            `You already have ${MAX_ACTIVE_MEDIA_ORDERS} media generations in progress. Wait for one to finish or stop waiting on an active request first.`,
          ),
          { code: 'TOO_MANY_ACTIVE_MEDIA_ORDERS' },
        );
      }
      this.pointers = next.map(p => ({ ...p }));
      result = this.listActiveMedia();
    });
    this.chain = run.catch(() => {});
    await run;
    return result;
  }
}

export interface PendingMediaHandoffEntry {
  ownerDid: string;
  purchaseId: string;
  approvalDigest: string;
  submitDeadlineAtMs: number;
  kind: ExternalMediaKind;
  prompt: string;
  model: string;
  filename: string;
  aspectRatio: ExternalMediaAspectRatio;
  resolution: ExternalImageResolution | ExternalVideoResolution;
  durationSeconds?: ExternalVideoDurationSeconds;
  generateAudio?: boolean;
  quote: ExternalMediaQuote;
  conversationId: string;
  assistantMessageRecordId?: string;
}

export interface MediaGenerateJobInput {
  purchaseId: string;
  mode: 'submit_and_deliver' | 'deliver_only';
  kind: ExternalMediaKind;
  model: string;
  filename: string;
  conversationId: string;
  assistantMessageRecordId: string;
  submitDeadlineAtMs: number;
}

export interface ActiveMediaOrderView extends ActiveMediaPointer {
  jobId?: string;
  jobStatus?: BackgroundJob['status'];
  stage?: string;
  mode?: 'submit_and_deliver' | 'deliver_only';
}

export interface StopWaitingResult {
  purchaseId: string;
  outcome: 'closed_unsubmitted' | 'already_reserved' | 'already_delivered' | 'already_abandoned';
  billedMayApply: boolean;
  message: string;
}

export interface OrphanMediaCandidate {
  purchaseId: string;
  kind: ExternalMediaKind;
  model: string;
  filename: string;
  conversationId: string;
  assistantMessageRecordId: string;
  submitDeadlineAtMs: number;
}

export interface ReconcileMediaReport {
  checkedPointers: number;
  recoveredFromDwn: number;
  enqueuedDeliverOnly: number;
  finalizedTerminal: number;
  removedDeleted: number;
  orphansChecked: number;
  skippedOwned: number;
  errors: number;
}

export interface ExternalMediaServiceOptions {
  getProxyClient?: () => ExternalMediaProxy | undefined;
  pointerStore?: ActiveMediaPointerStore;
  safety?: Pick<SafetyChecker, 'check'>;
  nowMs?: () => number;
  pollBackoffMs?: readonly number[];
  contentNotReadyBackoffMs?: readonly number[];
  maxContentNotReadyRetries?: number;
  reconcileIntervalMs?: number;
  onMediaUpdated?: (ownerDid: string, detail?: { purchaseId?: string; conversationId?: string }) => void;
  /** Optional test hook invoked right after placeholder commit and right before ActiveMediaPointer commit. */
  onAfterPlaceholderBeforePointerCommit?: (purchaseId: string) => Promise<void> | void;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('Media generation aborted.'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Media generation aborted.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isMediaGenerateJobInput(raw: unknown): raw is MediaGenerateJobInput {
  return (
    isRecord(raw) &&
    isValidMediaPurchaseId(raw.purchaseId) &&
    (raw.mode === 'submit_and_deliver' || raw.mode === 'deliver_only') &&
    (raw.kind === 'image' || raw.kind === 'video') &&
    typeof raw.model === 'string' &&
    raw.model.length > 0 &&
    typeof raw.filename === 'string' &&
    typeof raw.conversationId === 'string' &&
    raw.conversationId.length > 0 &&
    typeof raw.assistantMessageRecordId === 'string' &&
    raw.assistantMessageRecordId.length > 0 &&
    typeof raw.submitDeadlineAtMs === 'number' &&
    Number.isFinite(raw.submitDeadlineAtMs)
  );
}

function mapProxySubmitRejection(err: ExternalMediaProxyError): {
  terminal: boolean;
  failureCode: MediaOrderFailureCode;
  detail?: string;
} {
  switch (err.code) {
    case 'SUBMIT_DEADLINE_EXPIRED':
      return {
        terminal: true,
        failureCode: 'closed_unsubmitted',
        detail: 'This approval expired before the request was sent.',
      };
    case 'PURCHASE_BINDING_CONFLICT':
      return {
        terminal: true,
        failureCode: 'closed_unsubmitted',
        detail: 'This request was already closed before sending.',
      };
    case 'CATALOG_QUOTE_MISMATCH':
      return {
        terminal: true,
        failureCode: 'closed_unsubmitted',
        detail: 'Pricing or provider configuration changed before sending.',
      };
    case 'INTERACTIVE_TAB_REQUIRED':
      return {
        terminal: true,
        failureCode: 'closed_unsubmitted',
        detail: 'Keep Private Briand open while starting a new media generation.',
      };
    case 'WEEKLY_LIMIT_REACHED':
    case 'LLM_CREDITS_REQUIRED':
      return {
        terminal: true,
        failureCode: 'closed_unsubmitted',
        detail: formatMeteringErrorMessage('WEEKLY_LIMIT_REACHED', { bucket: err.bucket }),
      };
    case 'AI_PLAN_EXPIRED':
      return {
        terminal: true,
        failureCode: 'closed_unsubmitted',
        detail: formatMeteringErrorMessage('AI_PLAN_EXPIRED'),
      };
    case 'ACCOUNT_SUSPENDED':
      return {
        terminal: true,
        failureCode: 'closed_unsubmitted',
        detail: formatMeteringErrorMessage('ACCOUNT_SUSPENDED'),
      };
    case 'DAILY_SPEND_LIMIT':
    case 'DAILY_SPEND_CAP_EXCEEDED':
      return {
        terminal: true,
        failureCode: 'closed_unsubmitted',
        detail: formatMeteringErrorMessage('DAILY_SPEND_LIMIT'),
      };
    case 'SESSION_SPEND_LIMIT':
      return {
        terminal: true,
        failureCode: 'closed_unsubmitted',
        detail: formatMeteringErrorMessage('SESSION_SPEND_LIMIT'),
      };
    case 'METERING_UNAVAILABLE':
      return {
        terminal: false,
        failureCode: 'unresolved_no_receipt',
      };
    case 'EXTERNAL_MEDIA_DISABLED':
      return {
        terminal: true,
        failureCode: 'closed_unsubmitted',
        detail: 'External media generation is currently disabled.',
      };
    case 'MEDIA_OUTPUT_TOO_LARGE':
      return {
        terminal: true,
        failureCode: 'output_too_large',
      };
    case 'UPSTREAM_REJECTED':
      return {
        terminal: true,
        failureCode: 'rejected',
      };
    case 'MEDIA_SUBMIT_PENDING':
      return {
        terminal: false,
        failureCode: 'unresolved_no_receipt',
      };
    default:
      if (err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
        return {
          terminal: true,
          failureCode: 'rejected',
        };
      }
      return {
        terminal: false,
        failureCode: 'unresolved_no_receipt',
      };
  }
}

function mapTerminalProxyPurchaseToPatch(purchase: StoredProxyMediaPurchase): MediaMessagePatchUpdate | undefined {
  if (purchase.abandoned) {
    return {
      status: 'abandoned',
      ...(purchase.billingReason === 'closed_unsubmitted' ? { failureCode: 'closed_unsubmitted' as const } : {}),
    };
  }
  if (purchase.billingReason === 'closed_unsubmitted') {
    return {
      status: 'failed',
      failureCode: 'closed_unsubmitted',
      userDebitMicroUsd: 0,
      billing: 'released',
    };
  }
  if (purchase.billingReason === 'rejected') {
    return {
      status: 'failed',
      failureCode: 'rejected',
      userDebitMicroUsd: 0,
      billing: 'released',
    };
  }
  if (purchase.billingReason === 'cancelled_provider') {
    return {
      status: 'failed',
      failureCode: 'provider_cancelled',
      userDebitMicroUsd: purchase.userDebitMicroUsd,
      billing: purchase.billing,
      billingReason: purchase.billingReason,
    };
  }
  if (purchase.billingReason === 'failed_provider' || purchase.provider === 'failed') {
    return {
      status: 'failed',
      failureCode: 'provider_failed',
      userDebitMicroUsd: purchase.userDebitMicroUsd,
      billing: purchase.billing,
      billingReason: purchase.billingReason,
    };
  }
  if (purchase.billingReason === 'expired' || purchase.provider === 'expired') {
    return {
      status: 'failed',
      failureCode: 'expired',
      userDebitMicroUsd: purchase.userDebitMicroUsd,
      billing: purchase.billing,
      billingReason: purchase.billingReason,
    };
  }
  if (purchase.billingReason === 'unresolved_timeout' || purchase.provider === 'unresolved') {
    return {
      status: 'failed',
      failureCode: 'unresolved_no_receipt',
      userDebitMicroUsd: 0,
      billing: 'released',
    };
  }
  if (purchase.kind === 'image' && purchase.billing !== 'reserved') {
    if (purchase.billingReason === 'stream_interrupted' || purchase.billing === 'released') {
      return {
        status: 'failed',
        failureCode: 'undelivered_not_charged',
        userDebitMicroUsd: 0,
        billing: 'released',
      };
    }
    return {
      status: 'failed',
      failureCode: 'undelivered_charged',
      userDebitMicroUsd: purchase.userDebitMicroUsd,
      billing: 'settled',
    };
  }
  return undefined;
}

function resolveAuthoritativeImageBilling(params: {
  acked?: AckImageDeliveryResult;
  fallbackBilling?: 'reserved' | 'settled' | 'released';
  fallbackDebitMicroUsd?: number;
}): { billing: 'reserved' | 'settled' | 'released'; userDebitMicroUsd?: number } {
  const { acked, fallbackBilling, fallbackDebitMicroUsd } = params;
  if (acked) {
    if (acked.settlement === 'deferred_to_cron' || acked.purchase.billing === 'reserved') {
      return { billing: 'reserved', userDebitMicroUsd: undefined };
    }
    if (acked.purchase.billing === 'settled') {
      return { billing: 'settled', userDebitMicroUsd: acked.purchase.userDebitMicroUsd };
    }
    if (acked.purchase.billing === 'released') {
      return { billing: 'released', userDebitMicroUsd: 0 };
    }
  }
  if (fallbackBilling === 'settled') {
    return { billing: 'settled', userDebitMicroUsd: fallbackDebitMicroUsd };
  }
  if (fallbackBilling === 'released') {
    return { billing: 'released', userDebitMicroUsd: 0 };
  }
  return { billing: 'reserved', userDebitMicroUsd: undefined };
}

/**
 * Coordinates user-approved external media generation across:
 * - Unified pre-spend sequence (safety -> placeholder -> ActiveMediaPointer -> dispatch)
 * - Inline image generation inside `assistant.turn` (zero Pass-2 LLM call)
 * - Non-blocking `media.generate` `'media'` lane (`submit_and_deliver` + `deliver_only`)
 * - Stop-waiting cancellation with exact allocator-backed billing copy
 * - Ownership-safe `reconcileActiveMedia` (startup, 60s timer, timeout handoff, refresh)
 */
export class ExternalMediaService {
  private readonly pointerStore: ActiveMediaPointerStore;
  private readonly nowMs: () => number;
  private readonly pollBackoffMs: readonly number[];
  private readonly contentNotReadyBackoffMs: readonly number[];
  private readonly maxContentNotReadyRetries: number;
  private readonly reconcileIntervalMs: number;
  private readonly pendingHandoff = new Map<string, PendingMediaHandoffEntry>();
  private readonly pendingImageBytes = new Map<
    string,
    {
      bytes: Uint8Array;
      mimeType: string;
      filename: string;
      billing: 'reserved' | 'settled';
      userDebitMicroUsd?: number;
    }
  >();
  private readonly inFlightTurnOwned = new Set<string>();
  private readonly abandonedPurchases = new Set<string>();
  private readonly purchaseLocks = new Map<string, Promise<void>>();
  private readonly reconcileInFlight = new Map<string, Promise<ReconcileMediaReport>>();
  private readonly reconcileDirty = new Set<string>();
  private deliverySeq = 0;
  private reconcileTimer?: ReturnType<typeof setInterval>;
  private reconcileTimerOwner?: string;
  private disposed = false;

  constructor(
    private readonly workspace: BackgroundWorkspace,
    private readonly options: ExternalMediaServiceOptions = {},
  ) {
    this.pointerStore = options.pointerStore ?? new InMemoryActiveMediaPointerStore();
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.pollBackoffMs = options.pollBackoffMs ?? DEFAULT_POLL_BACKOFF_MS;
    this.contentNotReadyBackoffMs = options.contentNotReadyBackoffMs ?? DEFAULT_CONTENT_NOT_READY_BACKOFF_MS;
    this.maxContentNotReadyRetries = Math.max(
      0,
      Math.floor(options.maxContentNotReadyRetries ?? DEFAULT_MAX_CONTENT_NOT_READY_RETRIES),
    );
    this.reconcileIntervalMs = Math.max(50, options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS);
  }

  private getProxy(): ExternalMediaProxy {
    const proxy = this.options.getProxyClient?.();
    if (!proxy) {
      throw new ExternalMediaProxyError(
        503,
        'EXTERNAL_MEDIA_DISABLED',
        'External media generation proxy is not available on this worker.',
      );
    }
    return proxy;
  }

  private async bestEffortAckImageDelivery(
    purchaseId: string,
    signal?: AbortSignal,
  ): Promise<AckImageDeliveryResult | undefined> {
    const proxy = this.options.getProxyClient?.();
    if (!proxy) return undefined;
    try {
      return await proxy.ackImageDelivery(purchaseId, signal ? { signal } : undefined);
    } catch (err) {
      console.warn(
        JSON.stringify({
          event: 'external_media_ack_delivery_failed',
          purchaseId,
          ...(err instanceof ExternalMediaProxyError ? { status: err.status, code: err.code } : {}),
        }),
      );
      return undefined;
    }
  }

  private async withPurchaseLock<T>(purchaseId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.purchaseLocks.get(purchaseId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const next = prev.then(() => gate);
    this.purchaseLocks.set(purchaseId, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.purchaseLocks.get(purchaseId) === next) {
        this.purchaseLocks.delete(purchaseId);
      }
    }
  }

  /** Syncs the 60s periodic reconciler timer: active iff `activePointers.length > 0` and not disposed. */
  syncReconcileTimer(ownerDid: string): void {
    if (this.disposed) return;
    const hasPointers = this.pointerStore.listActiveMedia().length > 0;
    if (!hasPointers) {
      this.stopReconcileTimer();
      return;
    }
    if (this.reconcileTimer && this.reconcileTimerOwner === ownerDid) return;
    this.stopReconcileTimer();
    this.reconcileTimerOwner = ownerDid;
    this.reconcileTimer = setInterval(() => {
      if (this.disposed) {
        this.stopReconcileTimer();
        return;
      }
      if (this.pointerStore.listActiveMedia().length === 0) {
        this.stopReconcileTimer();
        return;
      }
      void this.reconcileActiveMedia(ownerDid).catch(() => {});
    }, this.reconcileIntervalMs);
    this.reconcileTimer.unref?.();
  }

  stopReconcileTimer(): void {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = undefined;
      this.reconcileTimerOwner = undefined;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopReconcileTimer();
    this.pendingHandoff.clear();
    this.pendingImageBytes.clear();
    this.inFlightTurnOwned.clear();
  }

  clearPendingHandoff(purchaseId: string): void {
    this.pendingHandoff.delete(purchaseId);
  }

  private isOwnedLocally(ownerDid: string, purchaseId: string): boolean {
    if (this.inFlightTurnOwned.has(purchaseId)) {
      return true;
    }
    const activeMediaJobs = this.workspace.coordinator.jobs.list(ownerDid, {
      activeOnly: true,
      limit: 100,
      kind: 'media.generate',
    });
    if (
      activeMediaJobs.some(
        job =>
          (job.status === 'queued' || job.status === 'running' || job.status === 'waiting_permission') &&
          job.progress?.mediaProgress?.purchaseId === purchaseId,
      )
    ) {
      return true;
    }
    const activeTurns = this.workspace.coordinator.jobs.list(ownerDid, {
      activeOnly: true,
      limit: 100,
      kind: 'assistant.turn',
    });
    if (activeTurns.some(job => job.progress?.pendingMedia?.purchaseId === purchaseId)) {
      return true;
    }
    return false;
  }

  private async addActivePointer(ownerDid: string, pointer: ActiveMediaPointer): Promise<void> {
    await this.pointerStore.commitActiveMedia(current => {
      const existingIdx = current.findIndex(item => item.purchaseId === pointer.purchaseId);
      if (existingIdx >= 0) {
        return current.map((item, i) => (i === existingIdx ? pointer : item));
      }
      return [...current, pointer];
    });
    this.syncReconcileTimer(ownerDid);
    this.options.onMediaUpdated?.(ownerDid, {
      purchaseId: pointer.purchaseId,
      conversationId: pointer.conversationId,
    });
  }

  private async removeActivePointer(ownerDid: string, purchaseId: string, conversationId?: string): Promise<void> {
    try {
      await this.pointerStore.commitActiveMedia(current => current.filter(item => item.purchaseId !== purchaseId));
    } catch {
      /* Next sweep will retry removal if DWN was transiently unavailable. */
    }
    this.syncReconcileTimer(ownerDid);
    this.options.onMediaUpdated?.(ownerDid, { purchaseId, ...(conversationId ? { conversationId } : {}) });
  }

  private async checkMessageState(
    ownerDid: string,
    conversationId: string,
    assistantMessageRecordId: string,
    purchaseId: string,
    context?: JobExecutionContext,
  ): Promise<'pending' | 'deleted' | 'abandoned' | 'delivered' | 'failed' | 'mismatch'> {
    const [convRes, msgRes] = await Promise.all([
      this.workspace.data(
        ownerDid,
        { operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'conversation', recordId: conversationId },
        context,
      ),
      this.workspace.data(
        ownerDid,
        { operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message', recordId: assistantMessageRecordId },
        context,
      ),
    ]);
    const conv = convRes.records?.[0];
    const msg = msgRes.records?.[0];
    if (!conv || !msg) return 'deleted';
    const order = isRecord(msg.data.mediaOrder) ? (msg.data.mediaOrder as unknown as MessageMediaOrder) : undefined;
    if (order && order.purchaseId !== purchaseId) return 'mismatch';
    if (!order || order.status === 'pending') return 'pending';
    if (order.status === 'abandoned') return 'abandoned';
    if (order.status === 'delivered') return 'delivered';
    return 'failed';
  }

  private async findSavedAttachmentInDwn(
    ownerDid: string,
    purchaseId: string,
    context?: JobExecutionContext,
  ): Promise<AttachmentRef | undefined> {
    const res = await this.workspace.data(
      ownerDid,
      { operation: 'find-attachment-by-upload-id', uploadId: externalMediaUploadId(purchaseId) },
      context,
    );
    return res.attachmentRef;
  }

  private enqueueDeliverOnlyJob(ownerDid: string, pointer: ActiveMediaPointer): BackgroundJob {
    this.deliverySeq += 1;
    const input: MediaGenerateJobInput = {
      purchaseId: pointer.purchaseId,
      mode: 'deliver_only',
      kind: pointer.kind,
      model: pointer.model,
      filename: pointer.filename,
      conversationId: pointer.conversationId,
      assistantMessageRecordId: pointer.assistantMessageRecordId,
      submitDeadlineAtMs: pointer.submitDeadlineAtMs,
    };
    const job = this.workspace.coordinator.jobs.enqueue({
      ownerDid,
      kind: 'media.generate',
      title: pointer.kind === 'image' ? 'Deliver generated image' : 'Generate video',
      input,
      idempotencyKey: `media.generate:deliver:${pointer.purchaseId}:${this.deliverySeq}`,
      maxAttempts: 1,
      origin: { channel: 'site', actorId: ownerDid },
    });
    this.workspace.coordinator.jobRunner.tick();
    return job;
  }

  /**
   * Executes the unified pre-spend sequence when an `assistant.turn` resumes with an approved media decision:
   * 1. Read-only Tinfoil safety check (`stage: 'input'`) on the frozen approved prompt.
   * 2. Verify parent conversation exists and `nowMs <= submitDeadlineAtMs`.
   * 3. Register `purchaseId` in RAM (`inFlightTurnOwned` + `pendingHandoff`) BEFORE writing placeholder.
   * 4. Commit placeholder assistant message FIRST (`logicalId: "${turnJobId}-assistant"`).
   * 5. Commit `ActiveMediaPointer` (`briand-state:media:v1`), enforcing the 16-active cap before spend.
   * 6. Images execute inline; videos enqueue a non-blocking `media.generate` (`submit_and_deliver`) job.
   * Zero Pass-2 LLM calls occur on approval.
   */
  async executeApprovedMediaTurn(params: {
    owner: string;
    state: ChatCheckpoint;
    decision: PendingMediaDecision;
    context: JobExecutionContext;
    persist: (stage: string) => void;
    noteStep: (
      id: string,
      label: string,
      status: 'running' | 'completed' | 'failed',
      stage?: string,
      detail?: string,
    ) => void;
  }): Promise<void> {
    const { owner, state, decision, context, persist, noteStep } = params;
    const purchaseId = decision.purchaseId;
    const prompt = decision.prompt;
    const model = decision.model;
    const filename = decision.filename;
    const aspectRatio = decision.aspectRatio;
    const resolution = decision.resolution;
    const quote = decision.quote;
    const submitDeadlineAtMs = decision.submitDeadlineAtMs;
    const approvalDigest = decision.approvalDigest;
    if (
      !purchaseId ||
      !isValidMediaPurchaseId(purchaseId) ||
      !prompt ||
      !model ||
      !filename ||
      !aspectRatio ||
      !resolution ||
      !quote ||
      !submitDeadlineAtMs ||
      !approvalDigest
    ) {
      throw new JobExecutionError('INVALID_MEDIA_DECISION', 'Approved media decision is incomplete.', false);
    }

    const kind = quote.kind;
    const conversationId = state.conversation!.id;

    // If this turn already finished writing the placeholder + answer earlier (e.g. crash before finalize), skip!
    if (state.answer && state.assistantMessage) {
      return;
    }

    // Step 1: Read-only Tinfoil safety check BEFORE placeholder or spend (skip only if placeholder already committed).
    if (!state.assistantMessage && this.options.safety) {
      noteStep('media-safety', 'Running safety checks', 'running', 'media_safety_check');
      const verdict = await this.options.safety.check({
        stage: 'input',
        intent: `User-approved external ${kind} generation prompt leaving the enclave to OpenRouter.`,
        content: { prompt, kind, model },
        signal: context.signal,
      });
      if (!verdict.allowed) {
        noteStep('media-safety', 'Safety check blocked request', 'failed', 'answer_generated');
        const blockedContent =
          'This media prompt could not pass Briand’s safety checks, so nothing was sent or counted against your weekly allowance. Revise the prompt and try again.';
        state.answer = makeMediaAnswer(blockedContent, model);
        state.partialText = blockedContent;
        state.answerReady = true;
        state.answerCreatedAt = nextAnswerCreatedAt(state);
        persist('answer_generated');
        return;
      }
      noteStep('media-safety', 'Safety checks passed', 'completed', 'media_safety_check');
    }

    // Step 2: Confirm parent conversation still exists and approval deadline has not expired (before placeholder).
    const convQuery = await this.workspace.data(
      owner,
      { operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'conversation', recordId: conversationId },
      context,
    );
    if (!convQuery.records?.[0]) {
      throw new JobExecutionError(
        'CONVERSATION_GONE',
        'This conversation was deleted while the media request was starting.',
        false,
      );
    }
    if (!state.assistantMessage && this.nowMs() > submitDeadlineAtMs) {
      const expiredContent =
        'This media approval expired before it could be sent — not counted against your weekly allowance. Ask again if you’d still like to create it.';
      state.answer = makeMediaAnswer(expiredContent, model);
      state.partialText = expiredContent;
      state.answerReady = true;
      state.answerCreatedAt = nextAnswerCreatedAt(state);
      persist('answer_generated');
      return;
    }

    // Step 2b: Verify the target assistant message still has attachment capacity BEFORE creating placeholder or spending.
    if (!state.assistantMessage) {
      const existingAttachments = sanitizeAssistantAttachmentRefs(state.generatedAttachments);
      const existingTotalBytes = existingAttachments.reduce((sum, item) => sum + item.size, 0);
      if (
        existingAttachments.length >= MAX_ASSISTANT_ATTACHMENTS ||
        existingTotalBytes >= MAX_ATTACHMENTS_TOTAL_BYTES
      ) {
        const mediaNoun = kind === 'image' ? 'image' : 'video';
        const limitContent =
          existingAttachments.length >= MAX_ASSISTANT_ATTACHMENTS
            ? `This reply already has the maximum of ${MAX_ASSISTANT_ATTACHMENTS} attached files, so the ${mediaNoun} couldn’t be added to this message — not counted against your weekly allowance. Ask in a new message to create it.`
            : `This reply already reached Briand’s 30 MiB attachment size limit, so the ${mediaNoun} couldn’t be added to this message — not counted against your weekly allowance. Ask in a new message to create it.`;
        noteStep('media-placeholder', 'Attachment limit reached', 'failed', 'answer_generated');
        state.answer = makeMediaAnswer(limitContent, model);
        state.partialText = limitContent;
        state.answerReady = true;
        state.answerCreatedAt = nextAnswerCreatedAt(state);
        persist('answer_generated');
        return;
      }
    }

    // Step 3: Register in RAM handoff & turn ownership BEFORE writing placeholder (prevents reconciler races!).
    const handoff: PendingMediaHandoffEntry = {
      ownerDid: owner,
      purchaseId,
      approvalDigest,
      submitDeadlineAtMs,
      kind,
      prompt,
      model,
      filename,
      aspectRatio,
      resolution,
      ...(decision.durationSeconds !== undefined ? { durationSeconds: decision.durationSeconds } : {}),
      ...(decision.generateAudio !== undefined ? { generateAudio: decision.generateAudio } : {}),
      quote,
      conversationId,
      ...(state.assistantMessage?.id ? { assistantMessageRecordId: state.assistantMessage.id } : {}),
    };
    this.inFlightTurnOwned.add(purchaseId);
    if (!this.abandonedPurchases.has(purchaseId)) {
      this.pendingHandoff.set(purchaseId, handoff);
    }
    let videoChildEnqueued = false;

    try {
      // Step 4: Commit placeholder assistant message FIRST (carrying any earlier turn savedReceipts/savedModules).
      const placeholderText = kind === 'image' ? 'Creating your image…' : 'Creating your video…';
      if (!state.assistantMessage) {
        noteStep(
          'media-placeholder',
          kind === 'image' ? 'Starting image generation' : 'Starting video generation',
          'running',
          'media_placeholder',
        );
        state.answerCreatedAt ??= nextAnswerCreatedAt(state);
        persist('reply_prepared');
        const { savedModules, savedReceipts, builds, assistantAttachments } = collectAssistantReplyMetadata(state);
        const initialOrder: MessageMediaOrder = {
          purchaseId,
          kind,
          model,
          filename,
          submitDeadlineAtMs,
          status: 'pending',
        };
        state.assistantMessage = await writeChatRecord(
          this.workspace,
          context,
          'message',
          {
            logicalId: `${context.lease.job.id}-assistant`,
            conversationId,
            replyTo: state.userMessage!.data.logicalId ?? state.userMessage!.id,
            role: 'assistant',
            content: placeholderText,
            sources: [],
            ...(assistantAttachments.length ? { attachments: assistantAttachments } : {}),
            ...(savedModules.size ? { savedModules: [...savedModules] } : {}),
            ...(savedReceipts.length ? { savedReceipts } : {}),
            ...(builds.length ? { appBuildJobIds: builds } : {}),
            mediaOrder: initialOrder,
            createdAt: state.answerCreatedAt,
            runId: context.lease.job.id,
          },
          'assistant-message',
        );
        persist('reply_saved');
      }

      const assistantMessageRecordId = state.assistantMessage.id;
      handoff.assistantMessageRecordId = assistantMessageRecordId;

      if (this.options.onAfterPlaceholderBeforePointerCommit) {
        await this.options.onAfterPlaceholderBeforePointerCommit(purchaseId);
      }

      // If Stop waiting ran right before pointer commit, patch the newly written placeholder cleanly without spending.
      if (this.abandonedPurchases.has(purchaseId)) {
        this.pendingHandoff.delete(purchaseId);
        const patched = await patchMediaResultOntoMessage({
          workspace: this.workspace,
          owner,
          conversationId,
          assistantMessageRecordId,
          purchaseId,
          kind,
          model,
          filename,
          submitDeadlineAtMs,
          update: { status: 'abandoned', failureCode: 'closed_unsubmitted' },
          nowMs: this.nowMs,
          context,
        });
        if ('message' in patched) {
          state.assistantMessage = { id: patched.message.id, data: patched.message.data };
        }
        const content =
          'message' in patched && typeof patched.message.data.content === 'string'
            ? patched.message.data.content
            : formatMediaStatusCopy({ status: 'abandoned', kind, failureCode: 'closed_unsubmitted' });
        state.answer = makeMediaAnswer(content, model);
        state.partialText = content;
        state.answerReady = true;
        persist('answer_generated');
        return;
      }

      // Step 5: Explicitly await CAS-confirmed ActiveMediaPointer write (enforces 16-active cap BEFORE spend!).
      const pointer: ActiveMediaPointer = {
        purchaseId,
        kind,
        model,
        filename,
        conversationId,
        assistantMessageRecordId,
        submitDeadlineAtMs,
        createdAt: new Date(this.nowMs()).toISOString(),
      };
      try {
        await this.addActivePointer(owner, pointer);
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === 'TOO_MANY_ACTIVE_MEDIA_ORDERS') {
          this.pendingHandoff.delete(purchaseId);
          const detail =
            err instanceof Error
              ? err.message
              : `You already have ${MAX_ACTIVE_MEDIA_ORDERS} media generations in progress.`;
          const patched = await patchMediaResultOntoMessage({
            workspace: this.workspace,
            owner,
            conversationId,
            assistantMessageRecordId,
            purchaseId,
            kind,
            model,
            filename,
            submitDeadlineAtMs,
            update: {
              status: 'failed',
              failureCode: 'closed_unsubmitted',
              userDebitMicroUsd: 0,
              billing: 'released',
              detail,
            },
            nowMs: this.nowMs,
            context,
          });
          if (patched.outcome === 'patched') {
            state.assistantMessage = { id: patched.message.id, data: patched.message.data };
          }
          const tooManyContent = formatMediaStatusCopy({
            status: 'failed',
            kind,
            failureCode: 'closed_unsubmitted',
            detail,
          });
          state.answer = makeMediaAnswer(tooManyContent, model);
          state.partialText = tooManyContent;
          state.answerReady = true;
          noteStep('media-placeholder', 'Too many active media generations', 'failed', 'answer_generated');
          persist('answer_generated');
          return;
        }
        throw err;
      }

      // Step 6A: Video -> enqueue non-blocking `media.generate` on `'media'` lane and finish turn immediately!
      if (kind === 'video') {
        const jobInput: MediaGenerateJobInput = {
          purchaseId,
          mode: 'submit_and_deliver',
          kind: 'video',
          model,
          filename,
          conversationId,
          assistantMessageRecordId,
          submitDeadlineAtMs,
        };
        this.workspace.coordinator.jobs.enqueue({
          ownerDid: owner,
          kind: 'media.generate',
          title: 'Generate video',
          input: jobInput,
          idempotencyKey: `media.generate:submit:${purchaseId}`,
          maxAttempts: 1,
          origin: context.lease.job.origin,
          parentId: context.lease.job.id,
        });
        videoChildEnqueued = true;
        this.workspace.coordinator.jobRunner.tick();
        noteStep('media-placeholder', 'Video generation queued', 'completed', 'answer_generated');
        state.answer = makeMediaAnswer(placeholderText, model);
        state.partialText = placeholderText;
        state.answerReady = true;
        persist('answer_generated');
        return;
      }

      // Step 6B: Image -> execute inline inside `assistant.turn` (zero Pass-2 LLM call).
      noteStep('media-image', 'Generating image', 'running', 'generating_image');
      await this.executeInlineImageDelivery({
        owner,
        state,
        handoff,
        assistantMessageRecordId,
        context,
        persist,
        noteStep,
      });
    } finally {
      this.inFlightTurnOwned.delete(purchaseId);
      if (kind === 'image' || !videoChildEnqueued) {
        this.pendingHandoff.delete(purchaseId);
      }
    }
  }

  private async executeInlineImageDelivery(params: {
    owner: string;
    state: ChatCheckpoint;
    handoff: PendingMediaHandoffEntry;
    assistantMessageRecordId: string;
    context: JobExecutionContext;
    persist: (stage: string) => void;
    noteStep: (
      id: string,
      label: string,
      status: 'running' | 'completed' | 'failed',
      stage?: string,
      detail?: string,
    ) => void;
  }): Promise<void> {
    const { owner, state, handoff, assistantMessageRecordId, context, persist, noteStep } = params;
    const { purchaseId, conversationId, model, filename, submitDeadlineAtMs } = handoff;

    // Step B first: check whether attachment bytes already exist in DWN (e.g. after permission wait or restart).
    const existingAttachment = await this.findSavedAttachmentInDwn(owner, purchaseId, context);
    if (existingAttachment) {
      this.pendingImageBytes.delete(purchaseId);
      await this.finishInlineImageWithAttachment(
        owner,
        state,
        handoff,
        assistantMessageRecordId,
        existingAttachment,
        undefined,
        undefined,
        context,
        persist,
        noteStep,
      );
      return;
    }

    // Resume optimization: if bytes are already buffered in RAM from a prior permission pause, write directly without calling proxy again.
    let buffered = this.pendingImageBytes.get(purchaseId);
    let userDebitMicroUsd: number | undefined = buffered?.userDebitMicroUsd;
    let billing: 'reserved' | 'settled' | 'released' | undefined = buffered?.billing;

    if (!buffered) {
      if (this.abandonedPurchases.has(purchaseId)) {
        const abandonedContent = formatMediaStatusCopy({
          status: 'abandoned',
          kind: 'image',
          failureCode: 'closed_unsubmitted',
        });
        state.answer = makeMediaAnswer(abandonedContent, model);
        state.partialText = abandonedContent;
        state.answerReady = true;
        persist('answer_generated');
        return;
      }

      const proxy = this.getProxy();
      // Delete prompt from RAM handoff once sent (never re-sent or persisted).
      this.pendingHandoff.delete(purchaseId);

      let response;
      try {
        response = await proxy.generateImage(
          {
            purchaseId,
            approvalDigest: handoff.approvalDigest,
            submitDeadlineAtMs,
            prompt: handoff.prompt,
            model,
            aspectRatio: handoff.aspectRatio,
            resolution: handoff.resolution as ExternalImageResolution,
            catalogVersion: handoff.quote.catalogVersion,
            expectedCeilingMicroUsd: handoff.quote.ceilingMicroUsd,
            providerOnly: [...handoff.quote.providerOnly],
            dataCollection: 'deny',
          },
          { signal: context.signal },
        );
      } catch (err) {
        if (this.abandonedPurchases.has(purchaseId)) {
          const abandonedContent = formatMediaStatusCopy({ status: 'abandoned', kind: 'image' });
          state.answer = makeMediaAnswer(abandonedContent, model);
          state.partialText = abandonedContent;
          state.answerReady = true;
          persist('answer_generated');
          return;
        }
        if (err instanceof ExternalMediaProxyError) {
          const mapped = mapProxySubmitRejection(err);
          if (!mapped.terminal) {
            // 503 MEDIA_SUBMIT_PENDING or transient 5xx: leave ActiveMediaPointer for 60s reconciler!
            noteStep('media-image', 'Checking provider status', 'completed', 'answer_generated');
            const pendingContent = 'Creating your image…';
            state.answer = makeMediaAnswer(pendingContent, model);
            state.partialText = pendingContent;
            state.answerReady = true;
            persist('answer_generated');
            return;
          }
          const patched = await patchMediaResultOntoMessage({
            workspace: this.workspace,
            owner,
            conversationId,
            assistantMessageRecordId,
            purchaseId,
            kind: 'image',
            model,
            filename,
            submitDeadlineAtMs,
            update: {
              status: 'failed',
              failureCode: mapped.failureCode,
              userDebitMicroUsd: 0,
              billing: 'released',
              ...(mapped.detail ? { detail: mapped.detail } : {}),
            },
            nowMs: this.nowMs,
            context,
          });
          await this.removeActivePointer(owner, purchaseId, conversationId);
          if (patched.outcome === 'patched') {
            state.assistantMessage = { id: patched.message.id, data: patched.message.data };
          }
          const content =
            patched.outcome === 'patched' && typeof patched.message.data.content === 'string'
              ? patched.message.data.content
              : formatMediaStatusCopy({
                  status: 'failed',
                  kind: 'image',
                  failureCode: mapped.failureCode,
                  userDebitMicroUsd: 0,
                  billing: 'released',
                  ...(mapped.detail ? { detail: mapped.detail } : {}),
                });
          noteStep('media-image', 'Image not created', 'failed', 'answer_generated');
          state.answer = makeMediaAnswer(content, model);
          state.partialText = content;
          state.answerReady = true;
          persist('answer_generated');
          return;
        }
        // Unknown network/abort failure after potential submission: leave ActiveMediaPointer for reconciler!
        noteStep('media-image', 'Checking provider status', 'completed', 'answer_generated');
        const pendingContent = 'Creating your image…';
        state.answer = makeMediaAnswer(pendingContent, model);
        state.partialText = pendingContent;
        state.answerReady = true;
        persist('answer_generated');
        return;
      }

      if (response.outcome === 'existing') {
        const terminalPatch = mapTerminalProxyPurchaseToPatch(response.purchase);
        if (terminalPatch) {
          const patched = await patchMediaResultOntoMessage({
            workspace: this.workspace,
            owner,
            conversationId,
            assistantMessageRecordId,
            purchaseId,
            kind: 'image',
            model,
            filename,
            submitDeadlineAtMs,
            update: terminalPatch,
            nowMs: this.nowMs,
            context,
          });
          await this.removeActivePointer(owner, purchaseId, conversationId);
          if (patched.outcome === 'patched') {
            state.assistantMessage = { id: patched.message.id, data: patched.message.data };
          }
          const content =
            'message' in patched && typeof patched.message.data.content === 'string'
              ? patched.message.data.content
              : 'Image generation ended.';
          state.answer = makeMediaAnswer(content, model);
          state.partialText = content;
          state.answerReady = true;
          persist('answer_generated');
          return;
        }
        // Still reserved/submitting at proxy: keep pointer for reconciler.
        const pendingContent = 'Creating your image…';
        state.answer = makeMediaAnswer(pendingContent, model);
        state.partialText = pendingContent;
        state.answerReady = true;
        persist('answer_generated');
        return;
      }

      const alreadySettled = response.settlement === 'settled';
      billing = alreadySettled ? 'settled' : 'reserved';
      userDebitMicroUsd = alreadySettled ? response.userDebitMicroUsd : undefined;
      const bytes = Buffer.from(response.b64Json, 'base64');
      const detectedMime = bytes.byteLength > 0 ? sniffImageMimeType(bytes) : undefined;
      if (!bytes.byteLength || bytes.byteLength > MAX_BACKGROUND_ATTACHMENT_BYTES || !detectedMime) {
        const failureCode: MediaOrderFailureCode =
          bytes.byteLength > MAX_BACKGROUND_ATTACHMENT_BYTES ? 'output_too_large' : 'provider_failed';
        const failureDebit = alreadySettled ? response.userDebitMicroUsd : 0;
        const failureBilling: 'settled' | 'released' = alreadySettled ? 'settled' : 'released';
        const patched = await patchMediaResultOntoMessage({
          workspace: this.workspace,
          owner,
          conversationId,
          assistantMessageRecordId,
          purchaseId,
          kind: 'image',
          model,
          filename,
          submitDeadlineAtMs,
          update: {
            status: 'failed',
            failureCode,
            userDebitMicroUsd: failureDebit,
            billing: failureBilling,
          },
          nowMs: this.nowMs,
          context,
        });
        await this.removeActivePointer(owner, purchaseId, conversationId);
        if (patched.outcome === 'patched') {
          state.assistantMessage = { id: patched.message.id, data: patched.message.data };
        }
        const content =
          patched.outcome === 'patched' && typeof patched.message.data.content === 'string'
            ? patched.message.data.content
            : formatMediaStatusCopy({
                status: 'failed',
                kind: 'image',
                failureCode,
                userDebitMicroUsd: failureDebit,
                billing: failureBilling,
              });
        noteStep('media-image', 'Image could not be saved', 'failed', 'answer_generated');
        state.answer = makeMediaAnswer(content, model);
        state.partialText = content;
        state.answerReady = true;
        persist('answer_generated');
        return;
      }

      buffered = {
        bytes: new Uint8Array(bytes),
        mimeType: detectedMime,
        filename: normalizeFilenameWithMime(filename, 'image', detectedMime),
        billing,
        ...(alreadySettled ? { userDebitMicroUsd: response.userDebitMicroUsd } : {}),
      };
      this.pendingImageBytes.set(purchaseId, buffered);
    }

    // Check abandonment / deletion before writing attachment.
    if (this.abandonedPurchases.has(purchaseId)) {
      this.pendingImageBytes.delete(purchaseId);
      await this.removeActivePointer(owner, purchaseId, conversationId);
      const abandonedContent = formatMediaStatusCopy({ status: 'abandoned', kind: 'image' });
      state.answer = makeMediaAnswer(abandonedContent, model);
      state.partialText = abandonedContent;
      state.answerReady = true;
      persist('answer_generated');
      return;
    }

    // Write encrypted attachment to DWN (let 401/403 bubble to waiting_permission while keeping RAM buffer).
    const written = await this.workspace.data(
      owner,
      {
        operation: 'write-attachment',
        operationId: externalMediaOperationId(purchaseId),
        uploadId: externalMediaUploadId(purchaseId),
        filename: buffered.filename,
        mimeType: buffered.mimeType,
        data: Buffer.from(buffered.bytes).toString('base64'),
      },
      context,
    );
    this.pendingImageBytes.delete(purchaseId);
    if (!written.attachmentRef) {
      throw new JobExecutionError(
        'ATTACHMENT_WRITE_UNCONFIRMED',
        'The generated image could not be saved to your wallet.',
      );
    }
    const ref: AttachmentRef = {
      recordId: written.attachmentRef.recordId,
      filename: written.attachmentRef.filename,
      mimeType: written.attachmentRef.mimeType,
      size: written.attachmentRef.size,
      sha256: written.attachmentRef.sha256,
      analysis: {
        status: 'ready',
        text: handoff.prompt.slice(0, 300),
        coverage: 'Generated image saved encrypted in your Enbox wallet.',
        model,
      },
    };
    await this.finishInlineImageWithAttachment(
      owner,
      state,
      handoff,
      assistantMessageRecordId,
      ref,
      userDebitMicroUsd,
      billing,
      context,
      persist,
      noteStep,
    );
  }

  private async finishInlineImageWithAttachment(
    owner: string,
    state: ChatCheckpoint,
    handoff: PendingMediaHandoffEntry,
    assistantMessageRecordId: string,
    ref: AttachmentRef,
    userDebitMicroUsd: number | undefined,
    billing: 'reserved' | 'settled' | 'released' | undefined,
    context: JobExecutionContext,
    persist: (stage: string) => void,
    noteStep: (
      id: string,
      label: string,
      status: 'running' | 'completed' | 'failed',
      stage?: string,
      detail?: string,
    ) => void,
  ): Promise<void> {
    // ONLY AFTER the complete usable image is parsed, validated, and saved to DWN, send the idempotent delivery receipt.
    // Transient post-save ack errors are logged safely without discarding the already-saved image.
    const acked = await this.bestEffortAckImageDelivery(handoff.purchaseId, context.signal);
    const resolvedBilling = resolveAuthoritativeImageBilling({
      acked,
      fallbackBilling: billing,
      fallbackDebitMicroUsd: userDebitMicroUsd,
    });
    const patched = await patchMediaResultOntoMessage({
      workspace: this.workspace,
      owner,
      conversationId: handoff.conversationId,
      assistantMessageRecordId,
      purchaseId: handoff.purchaseId,
      kind: 'image',
      model: handoff.model,
      filename: ref.filename,
      submitDeadlineAtMs: handoff.submitDeadlineAtMs,
      update: {
        status: 'delivered',
        attachment: ref,
        userDebitMicroUsd: resolvedBilling.userDebitMicroUsd,
        billing: resolvedBilling.billing,
      },
      nowMs: this.nowMs,
      context,
    });
    await this.removeActivePointer(owner, handoff.purchaseId, handoff.conversationId);
    if (patched.outcome === 'patched' || patched.outcome === 'output_too_large') {
      state.assistantMessage = { id: patched.message.id, data: patched.message.data };
    }
    if (patched.outcome === 'patched') {
      (state.generatedAttachments ??= []).push(ref);
      noteStep('media-image', 'Generated image', 'completed', 'answer_generated');
    } else {
      noteStep('media-image', 'Image delivery finished', 'completed', 'answer_generated');
    }
    const content =
      'message' in patched && typeof patched.message.data.content === 'string'
        ? patched.message.data.content
        : formatMediaStatusCopy({ status: 'delivered', kind: 'image' });
    state.answer = makeMediaAnswer(content, handoff.model);
    state.partialText = content;
    state.answerReady = true;
    persist('answer_generated');
  }

  /**
   * Executes a `'media.generate'` job on the `'media'` lane.
   * - `submit_and_deliver`: resolves frozen prompt/options from RAM handoff (deleting prompt once sent),
   *   calls `POST /v1/external-media/videos` at most once (zero worker retries), then polls & delivers.
   * - `deliver_only`: STRICTLY forbidden from calling first submission; only checks DWN, polls, downloads,
   *   saves encrypted attachment, CAS-patches message, and removes `ActiveMediaPointer`.
   */
  async runMediaGenerateJob(rawInput: unknown, context: JobExecutionContext): Promise<JobOutcome> {
    if (!isMediaGenerateJobInput(rawInput)) {
      throw new JobExecutionError('INVALID_MEDIA_JOB', 'Invalid media generation job payload.', false);
    }
    const owner = context.lease.ownerDid;
    const input = rawInput;
    const { purchaseId, mode, kind, model, filename, conversationId, assistantMessageRecordId, submitDeadlineAtMs } =
      input;

    const saveStage = (stage: string) => {
      context.checkpoint(stage, {
        purchaseId,
        mode,
        kind,
        model,
        filename,
        conversationId,
        assistantMessageRecordId,
        stage,
      });
    };
    try {
      saveStage('starting');

      if (this.abandonedPurchases.has(purchaseId)) {
        this.pendingHandoff.delete(purchaseId);
        await this.removeActivePointer(owner, purchaseId, conversationId);
        return { result: { purchaseId, status: 'abandoned', conversationId, assistantMessageRecordId } };
      }

      // Step A: Verify conversation & target message exist and are still pending.
      const msgState = await this.checkMessageState(
        owner,
        conversationId,
        assistantMessageRecordId,
        purchaseId,
        context,
      );
      if (msgState === 'deleted' || msgState === 'mismatch') {
        this.pendingHandoff.delete(purchaseId);
        await this.removeActivePointer(owner, purchaseId, conversationId);
        return { result: { purchaseId, status: msgState, conversationId, assistantMessageRecordId } };
      }
      if (msgState !== 'pending') {
        this.pendingHandoff.delete(purchaseId);
        await this.removeActivePointer(owner, purchaseId, conversationId);
        return { result: { purchaseId, status: msgState, conversationId, assistantMessageRecordId } };
      }

      // Step B: Check whether attachment already exists in DWN (e.g. crash recovery after write-attachment).
      const existingAttachment = await this.findSavedAttachmentInDwn(owner, purchaseId, context);
      if (existingAttachment) {
        this.pendingHandoff.delete(purchaseId);
        const acked = kind === 'image' ? await this.bestEffortAckImageDelivery(purchaseId, context.signal) : undefined;
        const resolvedBilling = kind === 'image' ? resolveAuthoritativeImageBilling({ acked }) : undefined;
        const patched = await patchMediaResultOntoMessage({
          workspace: this.workspace,
          owner,
          conversationId,
          assistantMessageRecordId,
          purchaseId,
          kind,
          model,
          filename: existingAttachment.filename,
          submitDeadlineAtMs,
          update: {
            status: 'delivered',
            attachment: existingAttachment,
            ...(resolvedBilling
              ? { userDebitMicroUsd: resolvedBilling.userDebitMicroUsd, billing: resolvedBilling.billing }
              : {}),
          },
          nowMs: this.nowMs,
          context,
        });
        await this.removeActivePointer(owner, purchaseId, conversationId);
        return {
          result: {
            purchaseId,
            status: patched.outcome === 'output_too_large' ? 'failed' : 'delivered',
            attachment: existingAttachment,
            conversationId,
            assistantMessageRecordId,
          },
        };
      }

      const proxy = this.getProxy();
      let purchase: StoredProxyMediaPurchase | undefined;

      // Step C1 (submit_and_deliver ONLY — deliver_only is STRICTLY forbidden from calling submitVideo!).
      if (mode === 'submit_and_deliver') {
        const handoff = await this.withPurchaseLock(purchaseId, async () => {
          if (this.abandonedPurchases.has(purchaseId)) {
            this.pendingHandoff.delete(purchaseId);
            return undefined;
          }
          const entry = this.pendingHandoff.get(purchaseId);
          // Delete prompt from worker RAM right before dispatch so it is never re-sent or retained.
          this.pendingHandoff.delete(purchaseId);
          return entry;
        });

        if (this.abandonedPurchases.has(purchaseId)) {
          await this.removeActivePointer(owner, purchaseId, conversationId);
          return { result: { purchaseId, status: 'abandoned', conversationId, assistantMessageRecordId } };
        }

        if (handoff) {
          if (this.nowMs() > handoff.submitDeadlineAtMs) {
            // Deadline expired before submit: cleanly tombstone unsubmitted if absent, else inspect existing.
            const cancelRes = await proxy.cancelPurchase(
              purchaseId,
              { suppressIfSubmitted: false, kind, model, catalogVersion: handoff.quote.catalogVersion },
              { signal: context.signal },
            );
            if (cancelRes.outcome === 'closed_unsubmitted') {
              await patchMediaResultOntoMessage({
                workspace: this.workspace,
                owner,
                conversationId,
                assistantMessageRecordId,
                purchaseId,
                kind,
                model,
                filename,
                submitDeadlineAtMs,
                update: {
                  status: 'failed',
                  failureCode: 'closed_unsubmitted',
                  userDebitMicroUsd: 0,
                  billing: 'released',
                  detail: 'This approval expired before the request was sent.',
                },
                nowMs: this.nowMs,
                context,
              });
              await this.removeActivePointer(owner, purchaseId, conversationId);
              return { result: { purchaseId, status: 'failed', failureCode: 'closed_unsubmitted' } };
            }
            purchase = cancelRes.purchase;
          } else {
            saveStage('submitting');
            try {
              const submitted = await proxy.submitVideo(
                {
                  purchaseId,
                  approvalDigest: handoff.approvalDigest,
                  submitDeadlineAtMs: handoff.submitDeadlineAtMs,
                  prompt: handoff.prompt,
                  model: handoff.model,
                  aspectRatio: handoff.aspectRatio,
                  resolution: handoff.resolution as ExternalVideoResolution,
                  durationSeconds: handoff.durationSeconds!,
                  ...(handoff.generateAudio !== undefined ? { generateAudio: handoff.generateAudio } : {}),
                  catalogVersion: handoff.quote.catalogVersion,
                  expectedCeilingMicroUsd: handoff.quote.ceilingMicroUsd,
                  providerOnly: [...handoff.quote.providerOnly],
                  dataCollection: 'deny',
                },
                { signal: context.signal },
              );
              purchase = submitted.purchase;
            } catch (err) {
              if (this.abandonedPurchases.has(purchaseId)) {
                await this.removeActivePointer(owner, purchaseId, conversationId);
                return { result: { purchaseId, status: 'abandoned', conversationId, assistantMessageRecordId } };
              }
              if (err instanceof ExternalMediaProxyError) {
                const mapped = mapProxySubmitRejection(err);
                if (!mapped.terminal) {
                  // 503 MEDIA_SUBMIT_PENDING or transient 5xx: leave ActiveMediaPointer for 60s reconciler!
                  saveStage('awaiting_provider_receipt');
                  return {
                    result: { purchaseId, status: 'pending_reconciliation', conversationId, assistantMessageRecordId },
                  };
                }
                await patchMediaResultOntoMessage({
                  workspace: this.workspace,
                  owner,
                  conversationId,
                  assistantMessageRecordId,
                  purchaseId,
                  kind,
                  model,
                  filename,
                  submitDeadlineAtMs,
                  update: {
                    status: 'failed',
                    failureCode: mapped.failureCode,
                    userDebitMicroUsd: 0,
                    billing: 'released',
                    ...(mapped.detail ? { detail: mapped.detail } : {}),
                  },
                  nowMs: this.nowMs,
                  context,
                });
                await this.removeActivePointer(owner, purchaseId, conversationId);
                return { result: { purchaseId, status: 'failed', failureCode: mapped.failureCode } };
              }
              if (context.signal.aborted) throw err;
              // Unknown transport failure: never retry submit from worker; leave pointer for reconciler!
              saveStage('awaiting_provider_receipt');
              return {
                result: { purchaseId, status: 'pending_reconciliation', conversationId, assistantMessageRecordId },
              };
            }
          }
        }
        // If `handoff` was missing (e.g. VM restarted before child started), fall through to deliver_only polling!
      }

      // Step C2: Shared poll -> download -> DWN write -> CAS patch -> remove pointer loop!
      return await this.deliverVideoPurchase({
        owner,
        input,
        initialPurchase: purchase,
        proxy,
        context,
        saveStage,
      });
    } catch (err) {
      // Preserve pendingHandoff ONLY when pausing in resumable waiting_permission before submit;
      // clear it immediately on terminal failure, timeout, or cancellation so sweeps never skip forever.
      if (!isResumablePermissionWaitError(err)) {
        this.pendingHandoff.delete(purchaseId);
      }
      throw err;
    }
  }

  private async deliverVideoPurchase(params: {
    owner: string;
    input: MediaGenerateJobInput;
    initialPurchase?: StoredProxyMediaPurchase;
    proxy: ExternalMediaProxy;
    context: JobExecutionContext;
    saveStage: (stage: string) => void;
  }): Promise<JobOutcome> {
    const { owner, input, proxy, context, saveStage } = params;
    const { purchaseId, kind, model, filename, conversationId, assistantMessageRecordId, submitDeadlineAtMs } = input;
    let purchase = params.initialPurchase;
    let pollAttempt = 0;

    // 1. Poll until provider reaches 'completed' or a terminal state.
    while (true) {
      context.assertActive();
      if (this.abandonedPurchases.has(purchaseId)) {
        await this.removeActivePointer(owner, purchaseId, conversationId);
        return { result: { purchaseId, status: 'abandoned', conversationId, assistantMessageRecordId } };
      }

      if (purchase) {
        const terminalPatch = mapTerminalProxyPurchaseToPatch(purchase);
        if (terminalPatch) {
          await patchMediaResultOntoMessage({
            workspace: this.workspace,
            owner,
            conversationId,
            assistantMessageRecordId,
            purchaseId,
            kind,
            model,
            filename,
            submitDeadlineAtMs,
            update: terminalPatch,
            nowMs: this.nowMs,
            context,
          });
          await this.removeActivePointer(owner, purchaseId, conversationId);
          return {
            result: {
              purchaseId,
              status: terminalPatch.status,
              ...('failureCode' in terminalPatch && terminalPatch.failureCode
                ? { failureCode: terminalPatch.failureCode }
                : {}),
            },
          };
        }
        if (purchase.provider === 'completed') {
          break;
        }
        saveStage(purchase.provider === 'submitting' ? 'awaiting_provider_receipt' : 'rendering');
        const delayMs = this.pollBackoffMs[Math.min(pollAttempt, this.pollBackoffMs.length - 1)]!;
        pollAttempt += 1;
        await sleepAbortable(delayMs, context.signal);
      } else {
        saveStage('checking_status');
      }

      try {
        purchase = await proxy.getPurchase(purchaseId, { poll: true, signal: context.signal });
      } catch (err) {
        if (context.signal.aborted) throw err;
        if (err instanceof ExternalMediaProxyError) {
          if (err.status === 429) {
            const waitMs = (err.retryAfterSec ?? 15) * 1000;
            await sleepAbortable(waitMs, context.signal);
            purchase = undefined;
            continue;
          }
          if (err.status === 404 && err.code === 'MEDIA_PURCHASE_NOT_FOUND') {
            if (this.nowMs() <= submitDeadlineAtMs) {
              const delayMs = this.pollBackoffMs[Math.min(pollAttempt, this.pollBackoffMs.length - 1)]!;
              pollAttempt += 1;
              await sleepAbortable(delayMs, context.signal);
              purchase = undefined;
              continue;
            }
            const cancelRes = await proxy.cancelPurchase(
              purchaseId,
              { suppressIfSubmitted: false, kind, model },
              { signal: context.signal },
            );
            if (cancelRes.outcome === 'closed_unsubmitted') {
              await patchMediaResultOntoMessage({
                workspace: this.workspace,
                owner,
                conversationId,
                assistantMessageRecordId,
                purchaseId,
                kind,
                model,
                filename,
                submitDeadlineAtMs,
                update: {
                  status: 'failed',
                  failureCode: 'closed_unsubmitted',
                  userDebitMicroUsd: 0,
                  billing: 'released',
                },
                nowMs: this.nowMs,
                context,
              });
              await this.removeActivePointer(owner, purchaseId, conversationId);
              return { result: { purchaseId, status: 'failed', failureCode: 'closed_unsubmitted' } };
            }
            purchase = cancelRes.purchase;
            continue;
          }
        }
        // Transient 5xx or network error during poll: back off and retry!
        const delayMs = this.pollBackoffMs[Math.min(pollAttempt, this.pollBackoffMs.length - 1)]!;
        pollAttempt += 1;
        await sleepAbortable(delayMs, context.signal);
        purchase = undefined;
      }
    }

    // 2. Download video bytes from proxy `/content` (attempting even past expires_at until authoritative HTTP 410!).
    saveStage('downloading');
    let downloadedBytes: Uint8Array | undefined;
    let contentNotReadyAttempts = 0;
    let transientDownloadAttempts = 0;
    while (!downloadedBytes) {
      context.assertActive();
      if (this.abandonedPurchases.has(purchaseId)) {
        await this.removeActivePointer(owner, purchaseId, conversationId);
        return { result: { purchaseId, status: 'abandoned', conversationId, assistantMessageRecordId } };
      }
      try {
        const res = await proxy.downloadVideoContent(purchaseId, { signal: context.signal });
        downloadedBytes = res.bytes;
      } catch (err) {
        if (context.signal.aborted) throw err;
        if (err instanceof ExternalMediaProxyError) {
          if (err.status === 410 || err.code === 'MEDIA_CONTENT_EXPIRED') {
            const latestPurchase = await proxy
              .getPurchase(purchaseId, { signal: context.signal })
              .catch(() => purchase);
            await patchMediaResultOntoMessage({
              workspace: this.workspace,
              owner,
              conversationId,
              assistantMessageRecordId,
              purchaseId,
              kind,
              model,
              filename,
              submitDeadlineAtMs,
              update: {
                status: 'failed',
                failureCode: 'expired',
                userDebitMicroUsd: latestPurchase?.userDebitMicroUsd,
                billing: latestPurchase?.billing,
                billingReason: latestPurchase?.billingReason,
              },
              nowMs: this.nowMs,
              context,
            });
            await this.removeActivePointer(owner, purchaseId, conversationId);
            return { result: { purchaseId, status: 'failed', failureCode: 'expired' } };
          }
          if (err.status === 413 || err.code === 'MEDIA_OUTPUT_TOO_LARGE') {
            await patchMediaResultOntoMessage({
              workspace: this.workspace,
              owner,
              conversationId,
              assistantMessageRecordId,
              purchaseId,
              kind,
              model,
              filename,
              submitDeadlineAtMs,
              update: {
                status: 'failed',
                failureCode: 'output_too_large',
                userDebitMicroUsd: purchase?.userDebitMicroUsd,
                billing: purchase?.billing,
                billingReason: purchase?.billingReason,
              },
              nowMs: this.nowMs,
              context,
            });
            await this.removeActivePointer(owner, purchaseId, conversationId);
            return { result: { purchaseId, status: 'failed', failureCode: 'output_too_large' } };
          }
          if (err.status === 429) {
            await sleepAbortable((err.retryAfterSec ?? 15) * 1000, context.signal);
            continue;
          }
          if (err.code === 'MEDIA_CONTENT_NOT_READY' || err.status === 409) {
            if (contentNotReadyAttempts >= this.maxContentNotReadyRetries) {
              const failureCode: MediaOrderFailureCode =
                purchase?.provider === 'expired' || purchase?.billingReason === 'expired'
                  ? 'expired'
                  : 'provider_failed';
              const counted = purchase?.billing === 'settled' && purchase?.billingReason === 'completed';
              const content =
                failureCode === 'expired'
                  ? formatMediaStatusCopy({
                      status: 'failed',
                      kind,
                      failureCode: 'expired',
                      userDebitMicroUsd: purchase?.userDebitMicroUsd,
                      billing: purchase?.billing,
                      billingReason: purchase?.billingReason,
                    })
                  : counted
                    ? 'The generated video finished at the provider, but its download link remained unavailable (counted against your weekly allowance).'
                    : purchase?.billing === 'released' ||
                        (purchase?.billing === 'settled' && purchase?.billingReason !== 'completed')
                      ? 'The generated video could not be downloaded from the provider — not counted against your weekly allowance.'
                      : 'The generated video finished at the provider, but its download link remained unavailable — it may still count against your weekly allowance.';
              await patchMediaResultOntoMessage({
                workspace: this.workspace,
                owner,
                conversationId,
                assistantMessageRecordId,
                purchaseId,
                kind,
                model,
                filename,
                submitDeadlineAtMs,
                update: {
                  status: 'failed',
                  failureCode,
                  userDebitMicroUsd: purchase?.userDebitMicroUsd,
                  billing: purchase?.billing,
                  billingReason: purchase?.billingReason,
                  content,
                },
                nowMs: this.nowMs,
                context,
              });
              await this.removeActivePointer(owner, purchaseId, conversationId);
              return { result: { purchaseId, status: 'failed', failureCode } };
            }
            const delayMs =
              this.contentNotReadyBackoffMs[
                Math.min(contentNotReadyAttempts, this.contentNotReadyBackoffMs.length - 1)
              ]!;
            contentNotReadyAttempts += 1;
            await sleepAbortable(delayMs, context.signal);
            // Re-poll proxy metadata (`?poll=1`) so a completed purchase initially missing `providerContentUrl`
            // can refresh its download URL instead of looping blindly on `/content`.
            try {
              const refreshed = await proxy.getPurchase(purchaseId, { poll: true, signal: context.signal });
              purchase = refreshed;
              const terminalPatch = mapTerminalProxyPurchaseToPatch(refreshed);
              if (terminalPatch) {
                await patchMediaResultOntoMessage({
                  workspace: this.workspace,
                  owner,
                  conversationId,
                  assistantMessageRecordId,
                  purchaseId,
                  kind,
                  model,
                  filename,
                  submitDeadlineAtMs,
                  update: terminalPatch,
                  nowMs: this.nowMs,
                  context,
                });
                await this.removeActivePointer(owner, purchaseId, conversationId);
                return {
                  result: {
                    purchaseId,
                    status: terminalPatch.status,
                    ...('failureCode' in terminalPatch && terminalPatch.failureCode
                      ? { failureCode: terminalPatch.failureCode }
                      : {}),
                  },
                };
              }
            } catch (pollErr) {
              if (context.signal.aborted) throw pollErr;
              if (pollErr instanceof ExternalMediaProxyError && pollErr.status === 429) {
                await sleepAbortable((pollErr.retryAfterSec ?? 15) * 1000, context.signal);
              }
            }
            continue;
          }
          if (err.status >= 500) {
            const delayMs =
              this.contentNotReadyBackoffMs[
                Math.min(transientDownloadAttempts, this.contentNotReadyBackoffMs.length - 1)
              ]!;
            transientDownloadAttempts += 1;
            await sleepAbortable(delayMs, context.signal);
            continue;
          }
        }
        const delayMs =
          this.contentNotReadyBackoffMs[Math.min(transientDownloadAttempts, this.contentNotReadyBackoffMs.length - 1)]!;
        transientDownloadAttempts += 1;
        await sleepAbortable(delayMs, context.signal);
      }
    }

    // 3. Validate downloaded video container bytes & size cap (<= 25 MiB).
    const detectedMime = downloadedBytes.byteLength > 0 ? sniffVideoMimeType(downloadedBytes) : undefined;
    if (
      !downloadedBytes.byteLength ||
      downloadedBytes.byteLength > MAX_BACKGROUND_VIDEO_ATTACHMENT_BYTES ||
      !detectedMime
    ) {
      const failureCode: MediaOrderFailureCode =
        downloadedBytes.byteLength > MAX_BACKGROUND_VIDEO_ATTACHMENT_BYTES ? 'output_too_large' : 'provider_failed';
      await patchMediaResultOntoMessage({
        workspace: this.workspace,
        owner,
        conversationId,
        assistantMessageRecordId,
        purchaseId,
        kind,
        model,
        filename,
        submitDeadlineAtMs,
        update: {
          status: 'failed',
          failureCode,
          userDebitMicroUsd: purchase?.userDebitMicroUsd,
          billing: purchase?.billing,
        },
        nowMs: this.nowMs,
        context,
      });
      await this.removeActivePointer(owner, purchaseId, conversationId);
      return { result: { purchaseId, status: 'failed', failureCode } };
    }

    // 4. Re-check abandonment & deletion before writing binary bytes to DWN.
    if (this.abandonedPurchases.has(purchaseId)) {
      await this.removeActivePointer(owner, purchaseId, conversationId);
      return { result: { purchaseId, status: 'abandoned', conversationId, assistantMessageRecordId } };
    }
    const preWriteState = await this.checkMessageState(
      owner,
      conversationId,
      assistantMessageRecordId,
      purchaseId,
      context,
    );
    if (preWriteState !== 'pending') {
      await this.removeActivePointer(owner, purchaseId, conversationId);
      return { result: { purchaseId, status: preWriteState, conversationId, assistantMessageRecordId } };
    }

    // 5. Write encrypted video attachment to DWN. Let 401/403 bubble to waiting_permission cleanly!
    saveStage('saving');
    const finalFilename = normalizeFilenameWithMime(filename, 'video', detectedMime);
    const written = await this.workspace.data(
      owner,
      {
        operation: 'write-attachment',
        operationId: externalMediaOperationId(purchaseId),
        uploadId: externalMediaUploadId(purchaseId),
        filename: finalFilename,
        mimeType: detectedMime,
        data: Buffer.from(downloadedBytes).toString('base64'),
      },
      context,
    );
    if (!written.attachmentRef) {
      throw new JobExecutionError(
        'ATTACHMENT_WRITE_UNCONFIRMED',
        'The generated video could not be saved to your wallet.',
      );
    }
    const ref: AttachmentRef = {
      recordId: written.attachmentRef.recordId,
      filename: written.attachmentRef.filename,
      mimeType: written.attachmentRef.mimeType,
      size: written.attachmentRef.size,
      sha256: written.attachmentRef.sha256,
      analysis: {
        status: 'ready',
        coverage: 'Generated video saved encrypted in your Enbox wallet.',
        model,
      },
    };

    // 6. CAS-patch target assistant message (strictly protecting `abandoned`, deletion, and 30 MiB cap).
    const patched = await patchMediaResultOntoMessage({
      workspace: this.workspace,
      owner,
      conversationId,
      assistantMessageRecordId,
      purchaseId,
      kind,
      model,
      filename: ref.filename,
      submitDeadlineAtMs,
      update: {
        status: 'delivered',
        attachment: ref,
        userDebitMicroUsd: purchase?.userDebitMicroUsd,
        billing: purchase?.billing,
      },
      nowMs: this.nowMs,
      context,
    });
    await this.removeActivePointer(owner, purchaseId, conversationId);
    return {
      result: {
        purchaseId,
        status:
          patched.outcome === 'output_too_large'
            ? 'failed'
            : patched.outcome === 'already_abandoned'
              ? 'abandoned'
              : patched.outcome === 'deleted'
                ? 'deleted'
                : 'delivered',
        attachment: ref,
        conversationId,
        assistantMessageRecordId,
      },
    };
  }

  /**
   * Stops waiting on an active media generation order:
   * - Acquires per-`purchaseId` lock
   * - Marks abandoned & clears RAM handoff
   * - Cancels any queued/running local `media.generate` child job
   * - Calls `POST /v1/external-media/purchases/:purchaseId/cancel` (`{ suppressIfSubmitted: true }`)
   * - CAS-patches the assistant message with exact allocator-backed billing copy
   * - Removes `ActiveMediaPointer`
   */
  async stopWaiting(
    ownerDid: string,
    purchaseId: string,
    hint?: { conversationId?: string; assistantMessageRecordId?: string },
  ): Promise<StopWaitingResult> {
    if (!isValidMediaPurchaseId(purchaseId)) {
      throw new TurnError(400, 'Invalid media purchase ID.');
    }
    return this.withPurchaseLock(purchaseId, async () => {
      const pointer = this.pointerStore.listActiveMedia().find(item => item.purchaseId === purchaseId);
      const handoff = this.pendingHandoff.get(purchaseId);
      this.abandonedPurchases.add(purchaseId);
      this.pendingHandoff.delete(purchaseId);
      this.pendingImageBytes.delete(purchaseId);

      // Cancel any queued/running local media.generate job for this purchase.
      const activeJobs = this.workspace.coordinator.jobs.list(ownerDid, {
        activeOnly: true,
        limit: 100,
        kind: 'media.generate',
      });
      for (const job of activeJobs) {
        if (job.progress?.mediaProgress?.purchaseId === purchaseId) {
          this.workspace.coordinator.jobRunner.cancel(ownerDid, job.id);
        }
      }

      const conversationId = pointer?.conversationId ?? handoff?.conversationId ?? hint?.conversationId;
      const assistantMessageRecordId =
        pointer?.assistantMessageRecordId ?? handoff?.assistantMessageRecordId ?? hint?.assistantMessageRecordId;
      const kind: ExternalMediaKind = pointer?.kind ?? handoff?.kind ?? 'video';
      const model = pointer?.model ?? handoff?.model ?? 'unknown';
      const filename = pointer?.filename ?? handoff?.filename ?? sanitizeMediaFilename(undefined, kind);
      const submitDeadlineAtMs = pointer?.submitDeadlineAtMs ?? handoff?.submitDeadlineAtMs ?? this.nowMs();

      // Call authoritative cancel endpoint with suppressIfSubmitted: true.
      const proxy = this.getProxy();
      const cancelRes = await proxy.cancelPurchase(purchaseId, {
        suppressIfSubmitted: true,
        kind,
        model,
        ...(handoff?.quote.catalogVersion ? { catalogVersion: handoff.quote.catalogVersion } : {}),
      });

      const closedUnsubmitted =
        cancelRes.outcome === 'closed_unsubmitted' || cancelRes.purchase.billingReason === 'closed_unsubmitted';
      const patchUpdate: MediaMessagePatchUpdate = closedUnsubmitted
        ? { status: 'abandoned', failureCode: 'closed_unsubmitted' }
        : { status: 'abandoned' };

      let patchOutcome: 'patched' | 'already_delivered' | 'already_abandoned' | 'other' = 'other';
      if (conversationId && assistantMessageRecordId) {
        const res = await patchMediaResultOntoMessage({
          workspace: this.workspace,
          owner: ownerDid,
          conversationId,
          assistantMessageRecordId,
          purchaseId,
          kind,
          model,
          filename,
          submitDeadlineAtMs,
          update: patchUpdate,
          nowMs: this.nowMs,
        });
        if (res.outcome === 'patched') patchOutcome = 'patched';
        else if (res.outcome === 'already_delivered') patchOutcome = 'already_delivered';
        else if (res.outcome === 'already_abandoned') patchOutcome = 'already_abandoned';
      }

      await this.removeActivePointer(ownerDid, purchaseId, conversationId);

      if (patchOutcome === 'already_delivered') {
        return {
          purchaseId,
          outcome: 'already_delivered',
          billedMayApply: true,
          message: 'This media generation already finished and is attached to your message.',
        };
      }
      if (closedUnsubmitted) {
        return {
          purchaseId,
          outcome: 'closed_unsubmitted',
          billedMayApply: false,
          message: formatMediaStatusCopy({ status: 'abandoned', kind, failureCode: 'closed_unsubmitted' }),
        };
      }
      return {
        purchaseId,
        outcome: patchOutcome === 'already_abandoned' ? 'already_abandoned' : 'already_reserved',
        billedMayApply: true,
        message: formatMediaStatusCopy({ status: 'abandoned', kind }),
      };
    });
  }

  /** Lists active media orders merged with live `media.generate` job progress. */
  listActiveOrders(ownerDid: string): ActiveMediaOrderView[] {
    const pointers = this.pointerStore.listActiveMedia();
    const activeJobs = this.workspace.coordinator.jobs.list(ownerDid, {
      activeOnly: true,
      limit: 100,
      kind: 'media.generate',
    });
    const jobByPurchase = new Map<string, BackgroundJob>();
    for (const job of activeJobs) {
      const pid = job.progress?.mediaProgress?.purchaseId;
      if (pid && !jobByPurchase.has(pid)) {
        jobByPurchase.set(pid, job);
      }
    }
    return pointers.map(pointer => {
      const job = jobByPurchase.get(pointer.purchaseId);
      return {
        ...pointer,
        ...(job
          ? {
              jobId: job.id,
              jobStatus: job.status,
              stage: job.progress?.mediaProgress?.stage ?? job.stage,
              mode: job.progress?.mediaProgress?.mode,
            }
          : {}),
      };
    });
  }

  /**
   * Coalesced single-flight reconciliation sweep:
   * - Never enters first submission!
   * - Skips any purchase owned by a live `assistant.turn` or a queued/running/waiting_permission `media.generate` child.
   * - Runs Steps A (message exists?) -> B (`find-attachment-by-upload-id`) -> C (`GET /purchases/:id`).
   * - Only recovers orphan placeholders when `hasHydratedMedia() === true`, unowned locally, AND `nowMs > submitDeadlineAtMs`.
   * - When `conversationId` + bounded `visibleCandidates` (max 20) are supplied, reloads ONLY each exact authoritative
   *   DWN `message` record by `recordId` (never scanning unrelated conversations) and uses ONLY DWN `submitDeadlineAtMs`.
   */
  reconcileActiveMedia(
    ownerDid: string,
    options?: {
      orphanCandidates?: readonly OrphanMediaCandidate[];
      conversationId?: string;
      visibleCandidates?: readonly VisibleMediaReconcileCandidate[];
    },
  ): Promise<ReconcileMediaReport> {
    if (this.disposed) {
      return Promise.resolve({
        checkedPointers: 0,
        recoveredFromDwn: 0,
        enqueuedDeliverOnly: 0,
        finalizedTerminal: 0,
        removedDeleted: 0,
        orphansChecked: 0,
        skippedOwned: 0,
        errors: 0,
      });
    }
    const existing = this.reconcileInFlight.get(ownerDid);
    if (existing) {
      this.reconcileDirty.add(ownerDid);
      return existing.then(() => {
        if (options?.orphanCandidates?.length || (options?.conversationId && options?.visibleCandidates?.length)) {
          return this.reconcileActiveMedia(ownerDid, options);
        }
        return this.reconcileInFlight.get(ownerDid) ?? existing;
      });
    }

    const run = (async (): Promise<ReconcileMediaReport> => {
      let lastReport: ReconcileMediaReport = {
        checkedPointers: 0,
        recoveredFromDwn: 0,
        enqueuedDeliverOnly: 0,
        finalizedTerminal: 0,
        removedDeleted: 0,
        orphansChecked: 0,
        skippedOwned: 0,
        errors: 0,
      };
      let pendingOptions:
        | {
            orphanCandidates?: readonly OrphanMediaCandidate[];
            conversationId?: string;
            visibleCandidates?: readonly VisibleMediaReconcileCandidate[];
          }
        | undefined = options;
      do {
        this.reconcileDirty.delete(ownerDid);
        lastReport = await this.executeReconcileSweep(ownerDid, pendingOptions);
        pendingOptions = undefined;
      } while (this.reconcileDirty.has(ownerDid) && !this.disposed);
      return lastReport;
    })();

    this.reconcileInFlight.set(ownerDid, run);
    return run.finally(() => {
      if (this.reconcileInFlight.get(ownerDid) === run) {
        this.reconcileInFlight.delete(ownerDid);
      }
      this.syncReconcileTimer(ownerDid);
    });
  }

  private async resolveVisibleOrphanCandidates(
    ownerDid: string,
    conversationId: string,
    visibleCandidates: readonly VisibleMediaReconcileCandidate[],
    pointerIds: ReadonlySet<string>,
    report: ReconcileMediaReport,
  ): Promise<OrphanMediaCandidate[]> {
    const resolved: OrphanMediaCandidate[] = [];
    const seenPurchases = new Set<string>();
    const bounded = visibleCandidates.slice(0, MAX_MEDIA_RECONCILE_CANDIDATES);

    for (const candidate of bounded) {
      if (this.disposed) break;
      const assistantMessageRecordId = candidate.assistantMessageRecordId.trim();
      const purchaseId = candidate.purchaseId.trim();
      if (!assistantMessageRecordId || !isValidMediaPurchaseId(purchaseId)) continue;
      if (pointerIds.has(purchaseId) || seenPurchases.has(purchaseId)) continue;
      seenPurchases.add(purchaseId);
      if (this.isOwnedLocally(ownerDid, purchaseId)) {
        report.skippedOwned += 1;
        continue;
      }
      try {
        const queried = await this.workspace.data(ownerDid, {
          operation: 'query',
          module: BRIAND_PROTOCOL_URI,
          path: 'message',
          recordId: assistantMessageRecordId,
        });
        const record = queried.records?.[0];
        if (!record) continue;
        if (record.data.conversationId !== conversationId || record.data.role !== 'assistant') continue;
        const rawOrder = record.data.mediaOrder;
        if (
          !isRecord(rawOrder) ||
          rawOrder.status !== 'pending' ||
          rawOrder.purchaseId !== purchaseId ||
          (rawOrder.kind !== 'image' && rawOrder.kind !== 'video') ||
          typeof rawOrder.model !== 'string' ||
          !rawOrder.model ||
          typeof rawOrder.filename !== 'string' ||
          typeof rawOrder.submitDeadlineAtMs !== 'number' ||
          !Number.isFinite(rawOrder.submitDeadlineAtMs)
        ) {
          continue;
        }
        resolved.push({
          purchaseId: rawOrder.purchaseId,
          kind: rawOrder.kind,
          model: rawOrder.model,
          filename: rawOrder.filename,
          conversationId,
          assistantMessageRecordId: record.id,
          submitDeadlineAtMs: rawOrder.submitDeadlineAtMs,
        });
      } catch {
        report.errors += 1;
      }
    }
    return resolved;
  }

  private async executeReconcileSweep(
    ownerDid: string,
    options?: {
      orphanCandidates?: readonly OrphanMediaCandidate[];
      conversationId?: string;
      visibleCandidates?: readonly VisibleMediaReconcileCandidate[];
    },
  ): Promise<ReconcileMediaReport> {
    const report: ReconcileMediaReport = {
      checkedPointers: 0,
      recoveredFromDwn: 0,
      enqueuedDeliverOnly: 0,
      finalizedTerminal: 0,
      removedDeleted: 0,
      orphansChecked: 0,
      skippedOwned: 0,
      errors: 0,
    };

    // Prune any stale RAM handoff entries whose owning turn/child is no longer live.
    for (const [purchaseId, entry] of this.pendingHandoff) {
      if (entry.ownerDid === ownerDid && !this.isOwnedLocally(ownerDid, purchaseId)) {
        this.pendingHandoff.delete(purchaseId);
      }
    }

    const pointers = this.pointerStore.listActiveMedia();
    const pointerIds = new Set(pointers.map(p => p.purchaseId));

    for (const pointer of pointers) {
      if (this.disposed) break;
      report.checkedPointers += 1;
      if (this.isOwnedLocally(ownerDid, pointer.purchaseId)) {
        report.skippedOwned += 1;
        continue;
      }
      try {
        await this.reconcileSinglePointer(ownerDid, pointer, report);
      } catch {
        report.errors += 1;
      }
    }

    // Orphan placeholder recovery ONLY when `briand-state:media:v1` hydrated cleanly AND past `submitDeadlineAtMs`.
    const hasVisibleCandidates = Boolean(options?.conversationId && options?.visibleCandidates?.length);
    if ((options?.orphanCandidates?.length || hasVisibleCandidates) && this.pointerStore.hasHydratedMedia()) {
      const candidateByPurchase = new Map<string, OrphanMediaCandidate>();
      if (hasVisibleCandidates) {
        const fromDwn = await this.resolveVisibleOrphanCandidates(
          ownerDid,
          options!.conversationId!,
          options!.visibleCandidates!,
          pointerIds,
          report,
        );
        for (const item of fromDwn) {
          candidateByPurchase.set(item.purchaseId, item);
        }
      }
      for (const item of options?.orphanCandidates ?? []) {
        if (!candidateByPurchase.has(item.purchaseId)) {
          candidateByPurchase.set(item.purchaseId, item);
        }
      }
      for (const candidate of candidateByPurchase.values()) {
        if (this.disposed) break;
        if (!isValidMediaPurchaseId(candidate.purchaseId)) continue;
        if (pointerIds.has(candidate.purchaseId)) continue;
        if (this.isOwnedLocally(ownerDid, candidate.purchaseId)) {
          report.skippedOwned += 1;
          continue;
        }
        if (this.nowMs() <= candidate.submitDeadlineAtMs) {
          continue;
        }
        report.orphansChecked += 1;
        try {
          await this.reconcileOrphanCandidate(ownerDid, candidate, report);
        } catch {
          report.errors += 1;
        }
      }
    }

    return report;
  }

  private async reconcileSinglePointer(
    ownerDid: string,
    pointer: ActiveMediaPointer,
    report: ReconcileMediaReport,
  ): Promise<void> {
    await this.withPurchaseLock(pointer.purchaseId, async () => {
      if (this.isOwnedLocally(ownerDid, pointer.purchaseId)) {
        report.skippedOwned += 1;
        return;
      }

      // Step A: Check target message & parent conversation in DWN.
      const msgState = await this.checkMessageState(
        ownerDid,
        pointer.conversationId,
        pointer.assistantMessageRecordId,
        pointer.purchaseId,
      );
      if (msgState === 'deleted' || msgState === 'mismatch') {
        await this.removeActivePointer(ownerDid, pointer.purchaseId, pointer.conversationId);
        report.removedDeleted += 1;
        return;
      }
      if (msgState !== 'pending') {
        if (msgState === 'delivered' && pointer.kind === 'image') {
          await this.bestEffortAckImageDelivery(pointer.purchaseId);
        }
        await this.removeActivePointer(ownerDid, pointer.purchaseId, pointer.conversationId);
        report.finalizedTerminal += 1;
        return;
      }

      // Step B: Check saved bytes via typed binary `find-attachment-by-upload-id` (throws on DWN failure — never infers absence!).
      const savedAttachment = await this.findSavedAttachmentInDwn(ownerDid, pointer.purchaseId);
      if (savedAttachment) {
        const acked = pointer.kind === 'image' ? await this.bestEffortAckImageDelivery(pointer.purchaseId) : undefined;
        const resolvedBilling = pointer.kind === 'image' ? resolveAuthoritativeImageBilling({ acked }) : undefined;
        await patchMediaResultOntoMessage({
          workspace: this.workspace,
          owner: ownerDid,
          conversationId: pointer.conversationId,
          assistantMessageRecordId: pointer.assistantMessageRecordId,
          purchaseId: pointer.purchaseId,
          kind: pointer.kind,
          model: pointer.model,
          filename: savedAttachment.filename,
          submitDeadlineAtMs: pointer.submitDeadlineAtMs,
          update: {
            status: 'delivered',
            attachment: savedAttachment,
            ...(resolvedBilling
              ? { userDebitMicroUsd: resolvedBilling.userDebitMicroUsd, billing: resolvedBilling.billing }
              : {}),
          },
          nowMs: this.nowMs,
        });
        await this.removeActivePointer(ownerDid, pointer.purchaseId, pointer.conversationId);
        report.recoveredFromDwn += 1;
        return;
      }

      // Step C: Query authoritative proxy status (`GET /v1/external-media/purchases/:purchaseId`).
      const proxy = this.getProxy();
      let purchase: StoredProxyMediaPurchase;
      try {
        purchase = await proxy.getPurchase(pointer.purchaseId);
      } catch (err) {
        if (err instanceof ExternalMediaProxyError && err.status === 404 && err.code === 'MEDIA_PURCHASE_NOT_FOUND') {
          if (this.nowMs() <= pointer.submitDeadlineAtMs) {
            return;
          }
          const cancelRes = await proxy.cancelPurchase(pointer.purchaseId, {
            suppressIfSubmitted: false,
            kind: pointer.kind,
            model: pointer.model,
          });
          if (cancelRes.outcome === 'closed_unsubmitted') {
            await patchMediaResultOntoMessage({
              workspace: this.workspace,
              owner: ownerDid,
              conversationId: pointer.conversationId,
              assistantMessageRecordId: pointer.assistantMessageRecordId,
              purchaseId: pointer.purchaseId,
              kind: pointer.kind,
              model: pointer.model,
              filename: pointer.filename,
              submitDeadlineAtMs: pointer.submitDeadlineAtMs,
              update: {
                status: 'failed',
                failureCode: 'closed_unsubmitted',
                userDebitMicroUsd: 0,
                billing: 'released',
              },
              nowMs: this.nowMs,
            });
            await this.removeActivePointer(ownerDid, pointer.purchaseId, pointer.conversationId);
            report.finalizedTerminal += 1;
            return;
          }
          purchase = cancelRes.purchase;
        } else {
          // Transient 5xx/429/network error: keep pointer and retry on next sweep!
          throw err;
        }
      }

      await this.applyProxyPurchaseInReconcile(ownerDid, pointer, purchase, report, false);
    });
  }

  private async reconcileOrphanCandidate(
    ownerDid: string,
    candidate: OrphanMediaCandidate,
    report: ReconcileMediaReport,
  ): Promise<void> {
    await this.withPurchaseLock(candidate.purchaseId, async () => {
      if (this.isOwnedLocally(ownerDid, candidate.purchaseId)) {
        report.skippedOwned += 1;
        return;
      }
      if (!this.pointerStore.hasHydratedMedia() || this.nowMs() <= candidate.submitDeadlineAtMs) {
        return;
      }

      const msgState = await this.checkMessageState(
        ownerDid,
        candidate.conversationId,
        candidate.assistantMessageRecordId,
        candidate.purchaseId,
      );
      if (msgState !== 'pending') return;

      const savedAttachment = await this.findSavedAttachmentInDwn(ownerDid, candidate.purchaseId);
      if (savedAttachment) {
        const acked =
          candidate.kind === 'image' ? await this.bestEffortAckImageDelivery(candidate.purchaseId) : undefined;
        const resolvedBilling = candidate.kind === 'image' ? resolveAuthoritativeImageBilling({ acked }) : undefined;
        await patchMediaResultOntoMessage({
          workspace: this.workspace,
          owner: ownerDid,
          conversationId: candidate.conversationId,
          assistantMessageRecordId: candidate.assistantMessageRecordId,
          purchaseId: candidate.purchaseId,
          kind: candidate.kind,
          model: candidate.model,
          filename: savedAttachment.filename,
          submitDeadlineAtMs: candidate.submitDeadlineAtMs,
          update: {
            status: 'delivered',
            attachment: savedAttachment,
            ...(resolvedBilling
              ? { userDebitMicroUsd: resolvedBilling.userDebitMicroUsd, billing: resolvedBilling.billing }
              : {}),
          },
          nowMs: this.nowMs,
        });
        report.recoveredFromDwn += 1;
        return;
      }

      const proxy = this.getProxy();
      const cancelRes = await proxy.cancelPurchase(candidate.purchaseId, {
        suppressIfSubmitted: false,
        kind: candidate.kind,
        model: candidate.model,
      });
      const pointer: ActiveMediaPointer = {
        ...candidate,
        createdAt: new Date(this.nowMs()).toISOString(),
      };
      if (cancelRes.outcome === 'closed_unsubmitted') {
        await patchMediaResultOntoMessage({
          workspace: this.workspace,
          owner: ownerDid,
          conversationId: candidate.conversationId,
          assistantMessageRecordId: candidate.assistantMessageRecordId,
          purchaseId: candidate.purchaseId,
          kind: candidate.kind,
          model: candidate.model,
          filename: candidate.filename,
          submitDeadlineAtMs: candidate.submitDeadlineAtMs,
          update: {
            status: 'failed',
            failureCode: 'closed_unsubmitted',
            userDebitMicroUsd: 0,
            billing: 'released',
          },
          nowMs: this.nowMs,
        });
        report.finalizedTerminal += 1;
        return;
      }
      await this.applyProxyPurchaseInReconcile(ownerDid, pointer, cancelRes.purchase, report, true);
    });
  }

  private async applyProxyPurchaseInReconcile(
    ownerDid: string,
    pointer: ActiveMediaPointer,
    purchase: StoredProxyMediaPurchase,
    report: ReconcileMediaReport,
    isOrphan: boolean,
  ): Promise<void> {
    const terminalPatch = mapTerminalProxyPurchaseToPatch(purchase);
    if (terminalPatch) {
      await patchMediaResultOntoMessage({
        workspace: this.workspace,
        owner: ownerDid,
        conversationId: pointer.conversationId,
        assistantMessageRecordId: pointer.assistantMessageRecordId,
        purchaseId: pointer.purchaseId,
        kind: pointer.kind,
        model: pointer.model,
        filename: pointer.filename,
        submitDeadlineAtMs: pointer.submitDeadlineAtMs,
        update: terminalPatch,
        nowMs: this.nowMs,
      });
      if (!isOrphan) {
        await this.removeActivePointer(ownerDid, pointer.purchaseId, pointer.conversationId);
      }
      report.finalizedTerminal += 1;
      return;
    }

    if (purchase.provider === 'submitting' && purchase.billing === 'reserved') {
      // Leave pointer (or persist recovered orphan pointer) for next 60s sweep until receipt or cron release.
      if (isOrphan) {
        await this.addActivePointer(ownerDid, pointer).catch(() => {});
      }
      return;
    }

    if (
      purchase.kind === 'video' &&
      !purchase.abandoned &&
      (purchase.provider === 'accepted' || purchase.provider === 'completed')
    ) {
      if (isOrphan) {
        await this.addActivePointer(ownerDid, pointer).catch(() => {});
      }
      this.enqueueDeliverOnlyJob(ownerDid, pointer);
      report.enqueuedDeliverOnly += 1;
    }
  }
}
