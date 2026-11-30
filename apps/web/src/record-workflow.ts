import type { ProtocolAction, RecordInput } from './api';
import { browserCanonical, browserHash } from './browser-protocols';

export const WORKFLOW_TTL_MS = 30 * 60 * 1000;

export type RecordWorkflowFailureKind =
  | 'authorization-required'
  | 'authorization-expired'
  | 'temporary-failure'
  | 'validation-error';

export type RecordWorkflowStatus = 'awaiting-wallet' | 'temporary-failure' | 'ready-to-review';

export interface PendingRecordWorkflow {
  schemaVersion: 1;
  workflowId: string;
  ownerDid: string;
  protocolId: string;
  protocolLabel?: string;
  draft: RecordInput;
  inputDigest: string;
  status: RecordWorkflowStatus;
  failureKind?: RecordWorkflowFailureKind;
  errorMessage?: string;
  createdAt: string;
  expiresAt: string;
}

export interface WorkflowStorageClient {
  readWorkflowState<T>(expectedOwner?: string, key?: string): Promise<T | undefined>;
  writeWorkflowState(
    owner: string,
    value: { expiresAt?: string; [key: string]: unknown },
    key?: string,
  ): Promise<void>;
  deleteWorkflowState(owner?: string, key?: string): Promise<void>;
}

export function classifyRecordWorkflowError(
  error: unknown,
  connectionState?: string,
): RecordWorkflowFailureKind {
  const status = typeof (error as { status?: unknown })?.status === 'number'
    ? (error as { status: number }).status
    : undefined;
  const issues = Array.isArray((error as { issues?: unknown })?.issues)
    ? ((error as { issues: unknown[] }).issues)
    : [];
  const msg = error instanceof Error ? error.message : String(error || '');

  if (issues.length > 0 || status === 400 || status === 422) {
    return 'validation-error';
  }
  if (
    connectionState === 'expired' ||
    connectionState === 'revoked' ||
    status === 401 ||
    /\b(renew|expired|revoked)\b/i.test(msg)
  ) {
    return 'authorization-expired';
  }
  if (
    connectionState === 'definition-outdated' ||
    status === 403 ||
    /\b(approve this browser|wallet permissions|protocol access)\b/i.test(msg)
  ) {
    return 'authorization-required';
  }
  return 'temporary-failure';
}

export async function computeWorkflowDigest(
  ownerDid: string,
  protocolId: string,
  draft: Pick<RecordInput, 'path' | 'data' | 'recordId'>,
): Promise<string> {
  return browserHash(
    `${ownerDid}\0${protocolId}\0${browserCanonical({
      path: draft.path,
      data: draft.data,
      recordId: draft.recordId ?? null,
    })}`,
  );
}

export async function savePendingRecordWorkflow(
  client: WorkflowStorageClient,
  input: {
    ownerDid: string;
    protocolId: string;
    protocolLabel?: string;
    draft: RecordInput;
    status: RecordWorkflowStatus;
    failureKind?: RecordWorkflowFailureKind;
    errorMessage?: string;
    workflowId?: string;
  },
  options: { now?: number; ttlMs?: number } = {},
): Promise<PendingRecordWorkflow> {
  const nowMs = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? WORKFLOW_TTL_MS;
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ttlMs).toISOString();
  const inputDigest = await computeWorkflowDigest(input.ownerDid, input.protocolId, input.draft);

  const workflow: PendingRecordWorkflow = {
    schemaVersion: 1,
    workflowId: input.workflowId || input.draft.idempotencyKey || crypto.randomUUID(),
    ownerDid: input.ownerDid,
    protocolId: input.protocolId,
    ...(input.protocolLabel ? { protocolLabel: input.protocolLabel } : {}),
    draft: structuredClone(input.draft),
    inputDigest,
    status: input.status,
    ...(input.failureKind ? { failureKind: input.failureKind } : {}),
    ...(input.errorMessage ? { errorMessage: input.errorMessage.slice(0, 400) } : {}),
    createdAt,
    expiresAt,
  };

  await client.writeWorkflowState(input.ownerDid, workflow as unknown as { expiresAt: string; [key: string]: unknown });
  return workflow;
}

export async function loadPendingRecordWorkflow(
  client: WorkflowStorageClient,
  expectedOwner: string,
  options: { now?: number } = {},
): Promise<PendingRecordWorkflow | undefined> {
  if (!expectedOwner) return undefined;
  const stored = await client.readWorkflowState<PendingRecordWorkflow>(expectedOwner);
  if (!stored) return undefined;

  const nowMs = options.now ?? Date.now();
  const expiresMs = Date.parse(stored.expiresAt);
  if (
    stored.schemaVersion !== 1 ||
    stored.ownerDid !== expectedOwner ||
    !Number.isFinite(expiresMs) ||
    expiresMs <= nowMs ||
    !stored.protocolId ||
    !stored.draft ||
    typeof stored.draft.path !== 'string'
  ) {
    await client.deleteWorkflowState(expectedOwner);
    return undefined;
  }

  const expectedDigest = await computeWorkflowDigest(stored.ownerDid, stored.protocolId, stored.draft);
  if (stored.inputDigest !== expectedDigest) {
    await client.deleteWorkflowState(expectedOwner);
    return undefined;
  }

  return stored;
}

export async function clearPendingRecordWorkflow(
  client: WorkflowStorageClient,
  ownerDid?: string,
): Promise<void> {
  await client.deleteWorkflowState(ownerDid);
}

export function toResumedProtocolAction(workflow: PendingRecordWorkflow): ProtocolAction {
  return {
    id: workflow.draft.idempotencyKey || workflow.workflowId,
    type: 'record_prepare',
    protocolId: workflow.protocolId,
    path: workflow.draft.path,
    data: workflow.draft.data,
    recordId: workflow.draft.recordId,
    parentContextId: workflow.draft.parentContextId,
    recipient: workflow.draft.recipient,
    protocolRole: workflow.draft.protocolRole,
    tags: workflow.draft.tags,
    dataFormat: workflow.draft.dataFormat,
    title: workflow.protocolLabel
      ? `Review ${workflow.protocolLabel} record`
      : 'Review resumed record',
  };
}
