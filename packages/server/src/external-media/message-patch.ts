import {
  MAX_ASSISTANT_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_TOTAL_BYTES,
  sanitizeAssistantAttachmentRefs,
  type AttachmentRef,
} from '@briand/shared/attachments';
import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import type { ExternalMediaKind, MediaOrderFailureCode, MessageMediaOrder } from '@briand/shared/external-media';
import { isRecord } from '@briand/shared/record-schema';
import type { JobExecutionContext } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import type { ProxyMediaBillingReason } from './proxy-client.js';

const MAX_CAS_PATCH_ATTEMPTS = 5;

export function formatMediaStatusCopy(params: {
  status: 'delivered' | 'abandoned' | 'failed';
  kind: ExternalMediaKind;
  failureCode?: MediaOrderFailureCode;
  userDebitMicroUsd?: number;
  billing?: 'reserved' | 'settled' | 'released';
  billingReason?: ProxyMediaBillingReason;
  detail?: string;
}): string {
  const mediaNoun = params.kind === 'image' ? 'image' : 'video';
  if (params.status === 'delivered') {
    return params.kind === 'image' ? 'Here is your generated image.' : 'Here is your generated video.';
  }
  if (params.status === 'abandoned') {
    if (params.failureCode === 'closed_unsubmitted') {
      return 'Canceled before sending — not counted against your weekly allowance.';
    }
    return 'Stopped waiting — the request was already sent, so it may still count against your weekly allowance.';
  }
  const counted = params.billing === 'settled' && params.billingReason === 'completed';
  switch (params.failureCode) {
    case 'closed_unsubmitted':
      return params.detail
        ? `${params.detail} It did not count against your weekly allowance.`
        : 'Canceled before sending — not counted against your weekly allowance.';
    case 'rejected':
      return params.detail
        ? `${params.detail} It did not count against your weekly allowance.`
        : `The media provider couldn’t accept this ${mediaNoun} request — not counted against your weekly allowance.`;
    case 'provider_cancelled':
      return counted
        ? `The provider canceled this ${mediaNoun} generation (counted against your weekly allowance).`
        : `The provider canceled this ${mediaNoun} generation — not counted against your weekly allowance.`;
    case 'provider_failed':
      return counted
        ? `Media generation failed at the provider (counted against your weekly allowance).`
        : `Media generation failed at the provider — not counted against your weekly allowance.`;
    case 'expired':
      return counted
        ? `The generated ${mediaNoun} expired before it could be saved to your wallet (counted against your weekly allowance).`
        : `The generated ${mediaNoun} expired before it could be saved to your wallet — not counted against your weekly allowance.`;
    case 'unresolved_no_receipt':
      return 'We couldn’t confirm whether the provider received this request, so the hold was released — not counted against your weekly allowance.';
    case 'undelivered_not_charged':
      return `The generated ${mediaNoun} couldn’t be delivered to your wallet — not counted against your weekly allowance.`;
    case 'undelivered_charged':
      return `The generated ${mediaNoun} counted against your weekly allowance but could not be recovered to your wallet.`;
    case 'output_too_large':
      if (params.billing === 'settled' && (!params.billingReason || params.billingReason === 'completed')) {
        return `The generated ${mediaNoun} exceeded Briand’s attachment size limit and could not be attached to this message (counted against your weekly allowance).`;
      }
      if (params.billing === 'released' || (params.billing === 'settled' && params.billingReason !== 'completed')) {
        return `The generated ${mediaNoun} exceeded Briand’s attachment size limit and could not be attached to this message — not counted against your weekly allowance.`;
      }
      return `The generated ${mediaNoun} exceeded Briand’s attachment size limit and could not be attached to this message.`;
    default:
      return 'Media generation could not be completed.';
  }
}

export type MediaMessagePatchUpdate =
  | {
      status: 'delivered';
      attachment: AttachmentRef;
      content?: string;
      userDebitMicroUsd?: number;
      billing?: 'reserved' | 'settled' | 'released';
      billingReason?: ProxyMediaBillingReason;
    }
  | {
      status: 'abandoned';
      failureCode?: MediaOrderFailureCode;
      content?: string;
    }
  | {
      status: 'failed';
      failureCode: MediaOrderFailureCode;
      content?: string;
      userDebitMicroUsd?: number;
      billing?: 'reserved' | 'settled' | 'released';
      billingReason?: ProxyMediaBillingReason;
      detail?: string;
    };

export type MediaMessagePatchOutcome =
  | { outcome: 'patched'; message: BackgroundDataRecord }
  | { outcome: 'output_too_large'; message: BackgroundDataRecord }
  | { outcome: 'already_abandoned'; message: BackgroundDataRecord }
  | { outcome: 'already_delivered'; message: BackgroundDataRecord }
  | { outcome: 'already_terminal'; message: BackgroundDataRecord }
  | { outcome: 'deleted' }
  | { outcome: 'mismatch' };

function readExistingOrder(data: Record<string, unknown>): MessageMediaOrder | undefined {
  const raw = data.mediaOrder;
  if (
    !isRecord(raw) ||
    typeof raw.purchaseId !== 'string' ||
    (raw.kind !== 'image' && raw.kind !== 'video') ||
    typeof raw.model !== 'string' ||
    typeof raw.filename !== 'string' ||
    typeof raw.submitDeadlineAtMs !== 'number' ||
    typeof raw.status !== 'string'
  ) {
    return undefined;
  }
  return raw as unknown as MessageMediaOrder;
}

function mergeAttachmentWithCap(
  existingRaw: unknown,
  incoming: AttachmentRef,
): { ok: true; attachments: AttachmentRef[] } | { ok: false } {
  if (!Number.isSafeInteger(incoming.size) || incoming.size < 0 || incoming.size > MAX_ATTACHMENT_BYTES) {
    return { ok: false };
  }
  const current = sanitizeAssistantAttachmentRefs(existingRaw);
  const existingIdx = current.findIndex(item => item.recordId === incoming.recordId);
  const next =
    existingIdx >= 0 ? current.map((item, i) => (i === existingIdx ? incoming : item)) : [...current, incoming];
  if (next.length > MAX_ASSISTANT_ATTACHMENTS) return { ok: false };
  const totalBytes = next.reduce((sum, item) => sum + item.size, 0);
  if (totalBytes > MAX_ATTACHMENTS_TOTAL_BYTES) return { ok: false };
  return { ok: true, attachments: next };
}

async function bestEffortTouchConversation(
  workspace: BackgroundWorkspace,
  owner: string,
  conversationId: string,
  purchaseId: string,
  nowIso: string,
  context?: JobExecutionContext,
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const queried = await workspace.data(
        owner,
        { operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'conversation', recordId: conversationId },
        context,
      );
      const latest = queried.records?.[0];
      if (!latest) return;
      const prevMs = Date.parse(String(latest.data.updatedAt ?? ''));
      const nextMs = Date.parse(nowIso);
      const updatedAt = new Date(
        Math.max(Number.isFinite(prevMs) ? prevMs : 0, Number.isFinite(nextMs) ? nextMs : Date.now()),
      ).toISOString();
      if (latest.data.updatedAt === updatedAt) return;
      await workspace.data(
        owner,
        {
          operation: 'commit',
          module: BRIAND_PROTOCOL_URI,
          path: 'conversation',
          recordId: latest.id,
          expectedDataCid: latest.dataCid,
          operationId: `media-touch:${purchaseId}:${latest.dataCid ?? 'init'}:${attempt}`,
          data: { ...latest.data, updatedAt },
        },
        context,
      );
      return;
    } catch (err) {
      if ((err as { code?: string })?.code === 'BACKGROUND_RECORD_CONFLICT') continue;
      return;
    }
  }
}

/**
 * Unified CAS message patcher used by inline image delivery, `media.generate` video delivery,
 * `stopWaiting`, and `reconcileActiveMedia`.
 *
 * Guarantees:
 * - Never resurrects a deleted conversation or deleted assistant message (`outcome: 'deleted'`).
 * - Strictly preserves `abandoned` against any late `delivered` or `failed` write (`outcome: 'already_abandoned'`).
 * - Preserves concurrent edits to unrelated message fields across CAS conflict retries.
 * - Enforces the `30 MiB` per-message aggregate attachment cap (`MAX_ATTACHMENTS_TOTAL_BYTES`),
 *   stamping `failed` / `output_too_large` instead of silently dropping or exceeding the cap.
 */
export async function patchMediaResultOntoMessage(params: {
  workspace: BackgroundWorkspace;
  owner: string;
  conversationId: string;
  assistantMessageRecordId: string;
  purchaseId: string;
  kind: ExternalMediaKind;
  model: string;
  filename: string;
  submitDeadlineAtMs: number;
  update: MediaMessagePatchUpdate;
  nowMs?: () => number;
  context?: JobExecutionContext;
}): Promise<MediaMessagePatchOutcome> {
  const {
    workspace,
    owner,
    conversationId,
    assistantMessageRecordId,
    purchaseId,
    kind,
    model,
    filename,
    submitDeadlineAtMs,
    update,
    context,
  } = params;
  const nowMs = params.nowMs ?? (() => Date.now());

  for (let attempt = 0; attempt < MAX_CAS_PATCH_ATTEMPTS; attempt += 1) {
    const [convResult, msgResult] = await Promise.all([
      workspace.data(
        owner,
        { operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'conversation', recordId: conversationId },
        context,
      ),
      workspace.data(
        owner,
        { operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'message', recordId: assistantMessageRecordId },
        context,
      ),
    ]);
    const convRecord = convResult.records?.[0];
    const msgRecord = msgResult.records?.[0];
    if (!convRecord || !msgRecord) {
      return { outcome: 'deleted' };
    }
    if (typeof msgRecord.data.conversationId === 'string' && msgRecord.data.conversationId !== conversationId) {
      return { outcome: 'mismatch' };
    }

    const existingOrder = readExistingOrder(msgRecord.data);
    if (existingOrder && existingOrder.purchaseId !== purchaseId) {
      return { outcome: 'mismatch' };
    }
    if (existingOrder?.status === 'abandoned') {
      return { outcome: 'already_abandoned', message: msgRecord };
    }
    if (existingOrder?.status === 'delivered') {
      return { outcome: 'already_delivered', message: msgRecord };
    }
    if (existingOrder?.status === 'failed') {
      return { outcome: 'already_terminal', message: msgRecord };
    }

    const baseOrder: MessageMediaOrder = existingOrder ?? {
      purchaseId,
      kind,
      model,
      filename,
      submitDeadlineAtMs,
      status: 'pending',
    };

    let nextData: Record<string, unknown>;
    let returnOutcome: 'patched' | 'output_too_large' = 'patched';
    let opTag: string = update.status;

    if (update.status === 'delivered') {
      const merged = mergeAttachmentWithCap(msgRecord.data.attachments, update.attachment);
      if (!merged.ok) {
        returnOutcome = 'output_too_large';
        opTag = 'output_too_large';
        const nextOrder: MessageMediaOrder = {
          purchaseId: baseOrder.purchaseId,
          kind: baseOrder.kind,
          model: baseOrder.model,
          filename: baseOrder.filename,
          submitDeadlineAtMs: baseOrder.submitDeadlineAtMs,
          status: 'failed',
          failureCode: 'output_too_large',
        };
        nextData = {
          ...msgRecord.data,
          content: formatMediaStatusCopy({
            status: 'failed',
            kind: baseOrder.kind,
            failureCode: 'output_too_large',
            userDebitMicroUsd: update.userDebitMicroUsd,
            billing: update.billing,
            billingReason: update.billingReason,
          }),
          mediaOrder: nextOrder,
        };
      } else {
        const nextOrder: MessageMediaOrder = {
          purchaseId: baseOrder.purchaseId,
          kind: baseOrder.kind,
          model: baseOrder.model,
          filename: update.attachment.filename || baseOrder.filename,
          submitDeadlineAtMs: baseOrder.submitDeadlineAtMs,
          status: 'delivered',
        };
        nextData = {
          ...msgRecord.data,
          content:
            update.content ??
            formatMediaStatusCopy({
              status: 'delivered',
              kind: baseOrder.kind,
            }),
          attachments: merged.attachments,
          mediaOrder: nextOrder,
        };
      }
    } else if (update.status === 'abandoned') {
      const nextOrder: MessageMediaOrder = {
        purchaseId: baseOrder.purchaseId,
        kind: baseOrder.kind,
        model: baseOrder.model,
        filename: baseOrder.filename,
        submitDeadlineAtMs: baseOrder.submitDeadlineAtMs,
        status: 'abandoned',
        ...(update.failureCode ? { failureCode: update.failureCode } : {}),
      };
      nextData = {
        ...msgRecord.data,
        content:
          update.content ??
          formatMediaStatusCopy({
            status: 'abandoned',
            kind: baseOrder.kind,
            failureCode: update.failureCode,
          }),
        mediaOrder: nextOrder,
      };
    } else {
      const nextOrder: MessageMediaOrder = {
        purchaseId: baseOrder.purchaseId,
        kind: baseOrder.kind,
        model: baseOrder.model,
        filename: baseOrder.filename,
        submitDeadlineAtMs: baseOrder.submitDeadlineAtMs,
        status: 'failed',
        failureCode: update.failureCode,
      };
      nextData = {
        ...msgRecord.data,
        content:
          update.content ??
          formatMediaStatusCopy({
            status: 'failed',
            kind: baseOrder.kind,
            failureCode: update.failureCode,
            userDebitMicroUsd: update.userDebitMicroUsd,
            billing: update.billing,
            billingReason: update.billingReason,
            detail: update.detail,
          }),
        mediaOrder: nextOrder,
      };
    }

    try {
      const committed = await workspace.data(
        owner,
        {
          operation: 'commit',
          module: BRIAND_PROTOCOL_URI,
          path: 'message',
          recordId: msgRecord.id,
          expectedDataCid: msgRecord.dataCid,
          operationId: `media-patch:${purchaseId}:${opTag}:${msgRecord.dataCid ?? 'init'}:${attempt}`,
          data: nextData,
        },
        context,
      );
      const updatedRecord: BackgroundDataRecord = {
        ...msgRecord,
        data: nextData,
        ...(committed.dataCid ? { dataCid: committed.dataCid } : {}),
      };
      await bestEffortTouchConversation(
        workspace,
        owner,
        conversationId,
        purchaseId,
        new Date(nowMs()).toISOString(),
        context,
      );
      return { outcome: returnOutcome, message: updatedRecord };
    } catch (err) {
      if ((err as { code?: string })?.code === 'BACKGROUND_RECORD_CONFLICT') {
        if (attempt + 1 < MAX_CAS_PATCH_ATTEMPTS) continue;
      }
      throw err;
    }
  }
  throw new Error('Could not apply media message update after concurrent modification retries.');
}
