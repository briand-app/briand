import type { AttachmentRef } from '@briand/shared/attachments';
export type { UsageEntry, UsageSummary, UsageMetric, UsageResponse } from '@briand/shared/usage';
import type { WebSource } from '@briand/shared/web-sources';
import type { SpiffeActorProvenance } from '@briand/shared/capability-contract';
import type { MemoryEvidence, MemoryKind, MemoryOriginClass, MemoryStatus } from '@briand/shared/memory';
import type { AppModelVariant } from '@briand/shared/app-model-variants';
import type {
  AppCodeAttemptTrace,
  AppPlanningAttemptTrace,
  InferenceRoundTrace,
  SharedFeedbackBundle,
  TraceErrorInfo,
  TracePolicyAudit,
  TraceToolRun,
  TurnPassTrace,
} from '@briand/shared/traces';
export type { AppModelVariant };
export interface ConversationDraftIds {
  conversation: string;
  userMessage: string;
  assistantMessage: string;
}

const rawApiOrigin = import.meta.env
  ? import.meta.env.VITE_API_ORIGIN || import.meta.env.VITE_PUBLIC_API_ORIGIN
  : undefined;
const defaultPagesOrigin =
  typeof window !== 'undefined' &&
  typeof window.location?.hostname === 'string' &&
  /(?:^|\.)briand\.(?:app|pages\.dev)$/i.test(window.location.hostname)
    ? 'https://api.briand.app'
    : '';
export const API_BASE = (rawApiOrigin || defaultPagesOrigin || '').trim().replace(/\/+$/, '');
let activeApiBase = API_BASE;
let sessionToken: string | undefined;
let expectedOwner: (() => string | undefined) | undefined;
export function setApiOwnerProvider(provider: () => string | undefined): void {
  expectedOwner = provider;
}
const sessionResetListeners = new Set<() => void>();

export function onInferenceSessionReset(listener: () => void): () => void {
  sessionResetListeners.add(listener);
  return () => {
    sessionResetListeners.delete(listener);
  };
}
export function getInferenceSessionToken(): string | undefined {
  return sessionToken;
}
export function setInferenceSessionToken(token: string | undefined): void {
  sessionToken = token && token.trim() ? token.trim() : undefined;
}
export function clearInferenceSessionToken(): void {
  sessionToken = undefined;
  for (const listener of sessionResetListeners) listener();
}
export function setApiOriginForTesting(origin?: string): void {
  activeApiBase = origin === undefined ? API_BASE : origin.trim().replace(/\/+$/, '');
  for (const listener of sessionResetListeners) listener();
}
export function apiUrl(path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`;
  return `${activeApiBase}/api${normalized}`;
}
export function apiCredentials(): RequestCredentials {
  return activeApiBase ? 'omit' : 'same-origin';
}
export function authHeaders(): Record<string, string> {
  const owner = expectedOwner?.();
  return {
    ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
    ...(owner ? { 'X-Enbox-Owner': owner } : {}),
  };
}
function mergeHeaders(extra?: HeadersInit): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...authHeaders() };
  if (!extra) return headers;
  if (extra instanceof Headers) {
    extra.forEach((value, key) => {
      headers[key] = value;
    });
    return headers;
  }
  if (Array.isArray(extra)) {
    for (const [key, value] of extra) headers[key] = value;
    return headers;
  }
  return { ...headers, ...extra };
}

export interface ModelRouting {
  chat: string;
  catalog: string;
  appPlanning: string;
  appCode: string;
  specialist: string;
  webSearch: string;
}

export interface SpeechVoiceOption {
  id: string;
  label: string;
  tone?: string;
  accent?: string;
}

export interface Status {
  inferenceReady: boolean;
  speechReady?: boolean;
  ttsReady?: boolean;
  ttsDefaultVoice?: string;
  ttsVoices?: SpeechVoiceOption[];
  version?: string;
  authenticated?: boolean;
  principal?: string;
  expiresAt?: string;
  model?: string;
  models?: Partial<ModelRouting>;
  appModelVariants?: AppModelVariant[];
  policyModel?: string;
  error?: string;
  // Browser-derived connection state, never an inference-server delegation.
  connected?: boolean;
  userDid?: string;
  delegateDid?: string;
  grantExpiresAt?: string;
  connection?: 'active' | 'expiring-soon' | 'definition-outdated' | 'expired' | 'revoked' | 'tenant-inactive';
}
export interface Conversation {
  id: string;
  logicalId?: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}
export interface SavedReceiptSummary {
  operationId: string;
  module: string;
  path?: string;
  operation?: 'create' | 'update' | 'delete';
  status: 'saved' | 'duplicate' | 'deleted';
}
export interface Message {
  id: string;
  logicalId?: string;
  conversationId?: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  reasoning?: string;
  runId?: string;
  actions?: ProtocolAction[];
  attachments?: AttachmentRef[];
  sources?: WebSource[];
  savedModules?: string[];
  savedReceipts?: SavedReceiptSummary[];
  appBuildJobIds?: string[];
  appPublishJobIds?: string[];
  pendingSync?: boolean;
  interrupted?: boolean;
}
export interface Memory {
  id: string;
  content: string;
  category: string;
  updatedAt: string;
  createdAt?: string;
  kind?: MemoryKind;
  status?: MemoryStatus;
  originClass?: MemoryOriginClass;
  slotKey?: string;
  evidence?: MemoryEvidence[];
  supersedesId?: string;
  supersededById?: string;
  mergedFromIds?: string[];
  reviewedPredecessorVersion?: string;
  stagingProposalId?: string;
  validFrom?: string;
  effectiveUntil?: string;
  provenance?: SpiffeActorProvenance;
  sourceConversationId?: string;
  sourceMessageId?: string;
  pendingSync?: boolean;
}
export interface Activity {
  id?: string;
  label: string;
  status?: string;
  detail?: string;
}
export interface Run {
  id: string;
  traceId?: string;
  kind?: string;
  conversationId?: string;
  userMessageId?: string;
  assistantMessageId?: string;
  messageId?: string;
  appId?: string;
  versionId?: string;
  parentJobId?: string;
  createdAt: string;
  updatedAt?: string;
  durationMs?: number;
  model?: string;
  modelVariant?: string;
  buildModels?: { appPlanning: string; appCode: string };
  status?: string;
  finishReason?: string;
  generationIds?: string[];
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number; cost?: number };
  subagents?: {
    id: string;
    role: string;
    task: string;
    status: string;
    content?: string;
    reasoningDetails?: unknown[];
    durationMs?: number;
  }[];
  reasoningDetails?: Array<Record<string, unknown> & { text?: string; summary?: string }>;
  toolRuns?: TraceToolRun[];
  rounds?: InferenceRoundTrace[];
  passes?: TurnPassTrace[];
  policy?: TracePolicyAudit;
  systemPrompt?: string;
  recalledMemoryIds?: string[];
  recalledMemories?: Array<{ id: string; content: string; kind?: string; originClass?: string; status?: string }>;
  steps?: Array<{ id: string; label: string; status: string; detail?: string }>;
  saves?: Record<string, unknown>;
  queuedApps?: Array<{ jobId: string; kind?: string; buildJobId?: string }>;
  planningAttempts?: AppPlanningAttemptTrace[];
  codeAttempts?: AppCodeAttemptTrace[];
  question?: string;
  url?: string;
  deploymentId?: string;
  rawOutput?: string;
  extractedCount?: number;
  savedCount?: number;
  rejectedCandidates?: Array<{ module?: string; path?: string; reason: string }>;
  reviewIds?: string[];
  receiptIds?: string[];
  error?: TraceErrorInfo;
  memoryError?: string;
  sources?: WebSource[];
  pendingSync?: boolean;
}

import type {
  AccountDwnNodeStatus,
  AccountEntitlementGrant,
  AccountEntitlementOverview,
  AccountLlmPurposeUsage,
  AccountLlmUsageSummary,
  AccountOverviewResponse,
  AccountStorageLease,
  AccountWorkspaceSummary,
} from '@briand/shared/account-overview';
export type {
  AccountDwnNodeStatus,
  AccountEntitlementGrant,
  AccountEntitlementOverview,
  AccountLlmPurposeUsage,
  AccountLlmUsageSummary,
  AccountOverviewResponse,
  AccountStorageLease,
  AccountWorkspaceSummary,
};
export type AccountEntitlementSummary = AccountEntitlementOverview;
export interface RedeemEntitlementsResponse {
  redeemed: {
    addedVmDays: number;
    addedLlmMicros: number;
    vmSeatExpiresAt: string | null;
    llmGrantedMicros: number;
  };
  status: AccountEntitlementOverview;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public issues: { path: string; message: string }[] = [],
    public code?: string,
  ) {
    super(message);
  }
}
/** `timeoutMs` bounds the whole exchange. Without it a request waits as long as the network lets it. */
export async function api<T>(path: string, options?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const isLogout = path === '/auth/logout';
  const { timeoutMs, ...init } = options ?? {};
  const deadline = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
  const signal = deadline && init.signal ? AbortSignal.any([init.signal, deadline]) : (deadline ?? init.signal);
  try {
    let response: Response, body: any;
    try {
      response = await fetch(apiUrl(path), {
        credentials: apiCredentials(),
        ...init,
        ...(signal ? { signal } : {}),
        headers: mergeHeaders(init.headers),
      });
      body = await response.json().catch(() => {
        if (deadline?.aborted) throw deadline.reason;
        return {};
      });
    } catch (error) {
      if (deadline?.aborted && !init.signal?.aborted)
        throw new ApiError('Briand did not answer in time. Try again.', 504);
      throw error;
    }
    if (response.status === 401) clearInferenceSessionToken();
    if (!response.ok)
      throw new ApiError(
        body.error || `Request failed (${response.status}). Please try again.`,
        response.status,
        Array.isArray(body.issues)
          ? body.issues.filter(
              (issue: unknown) =>
                issue &&
                typeof issue === 'object' &&
                typeof (issue as { path?: unknown }).path === 'string' &&
                typeof (issue as { message?: unknown }).message === 'string',
            )
          : [],
        typeof body.code === 'string' ? body.code : undefined,
      );
    return body as T;
  } finally {
    if (isLogout) clearInferenceSessionToken();
  }
}
export interface InferenceContextMessage {
  role: 'user' | 'assistant';
  content: string;
}
export interface InferenceMemory {
  id: string;
  content: string;
  category?: string;
  kind?: MemoryKind;
  status?: MemoryStatus;
  originClass?: MemoryOriginClass;
  slotKey?: string;
  source?: {
    protocol?: string;
    protocolId?: string;
    path?: string;
    recordId?: string;
    sourceMessageId?: string;
    conversationId?: string;
    sourceType?: string;
    updatedAt?: string;
    trust?: string;
    actorSpiffeId?: string;
  };
}
export async function streamInference(
  body: { messages: InferenceContextMessage[]; memories: InferenceMemory[]; coordinate: boolean },
  onEvent: (event: Record<string, unknown>) => void,
  signal: AbortSignal,
) {
  const response = await fetch(apiUrl('/inference'), {
    method: 'POST',
    credentials: apiCredentials(),
    headers: mergeHeaders(),
    body: JSON.stringify(body),
    signal,
  });
  if (response.status === 401) clearInferenceSessionToken();
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new ApiError(
      data.error || `Unable to run inference (${response.status}).`,
      response.status,
      [],
      typeof data.code === 'string' ? data.code : undefined,
    );
  }
  if (!response.body) throw new Error('Your browser could not open the inference stream.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '',
    bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      bytes += value?.byteLength || 0;
      if (bytes > 4_000_000) throw new Error('The inference response exceeded the supported size.');
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split('\n');
      pending = lines.pop() || '';
      for (const line of lines) if (line.trim()) onEvent(JSON.parse(line));
      if (done) {
        if (pending.trim()) onEvent(JSON.parse(pending));
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export interface ProtocolSummary {
  workflow?: string;
  id: string;
  label: string;
  description: string;
  protocol: string;
  source: 'catalog' | 'imported';
  authorized: boolean;
  writable?: boolean;
  installed: boolean | null;
  paths: string[];
}
export interface ProtocolPath {
  path: string;
  type: string;
  schemaUri?: string;
  schema?: import('./SchemaFields').JsonSchema;
  dataFormats: string[];
  encrypted: boolean;
  immutable: boolean;
  parentPath?: string;
  role: boolean;
  roles: string[];
  tagsSchema?: import('./SchemaFields').JsonSchema;
  rules: Record<string, unknown>;
  supported: boolean;
  reason?: string;
}
export interface ProtocolDetail extends Omit<ProtocolSummary, 'paths'> {
  definition: Record<string, unknown>;
  schemas: Record<string, import('./SchemaFields').JsonSchema>;
  paths: ProtocolPath[];
}
export interface ProtocolRecord {
  id: string;
  path: string;
  data: unknown;
  createdAt: string;
  updatedAt: string;
  contextId?: string;
  parentContextId?: string;
  recipient?: string;
  tags?: Record<string, unknown>;
  protocolRole?: string;
  dataFormat: string;
  encrypted: boolean;
  immutable: boolean;
}
export interface RecordInput {
  path: string;
  data: unknown;
  recordId?: string;
  parentContextId?: string;
  recipient?: string;
  tags?: Record<string, unknown>;
  protocolRole?: string;
  dataFormat?: string;
  idempotencyKey: string;
}
export interface InlineWorkerProposal {
  id: string;
  proposalId: string;
  runId: string;
  workerDid: string;
  slotIndex: number;
  title: string;
  summary: string;
  targetProtocol: string;
  targetPath: string;
  recordData: Record<string, unknown>;
  diffSummary: string;
  status: 'pending' | 'accepted' | 'rejected';
  taintLabels?: import('@briand/shared/capability-contract').FidesTaintLabel[];
  sourceRecordIds?: string[];
  sourceConversationIds?: string[];
  workerSignature?: string;
  workerPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  createdAt: string;
}
export interface ProtocolAction {
  id: string;
  type: 'protocol_install' | 'record_prepare' | 'worker_proposal';
  protocolId: string;
  title?: string;
  path?: string;
  data?: unknown;
  recordId?: string;
  parentContextId?: string;
  recipient?: string;
  protocolRole?: string;
  tags?: Record<string, unknown>;
  dataFormat?: string;
  slotIndex?: number;
  workerName?: string;
  workerRole?: string;
  proposal?: InlineWorkerProposal;
  pendingRecord?: import('@briand/shared/record-schema').PendingRecordDraft;
  pendingRecords?: import('@briand/shared/record-schema').PendingRecordDraft[];
  moduleUri?: string;
  moduleLabel?: string;
  authorized?: boolean;
  grantWorker?: { slotIndex: number; workerName: string; allowWrite?: boolean };
  subagent?: import('@briand/shared/record-schema').SubagentRunTelemetry;
}

export interface SpeechTranscriptionResponse {
  text: string;
  model: string;
  durationSeconds?: number;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number; cost?: number };
}

export async function transcribeSpeech(
  body: { audio: string; format: 'wav' | 'webm' | 'mp4' | 'm4a' | 'ogg' | 'mp3'; language?: string },
  signal?: AbortSignal,
  options?: { replace?: boolean },
): Promise<SpeechTranscriptionResponse> {
  const path = options?.replace ? '/inference/transcribe?replace=1' : '/inference/transcribe';
  return api<SpeechTranscriptionResponse>(path, {
    method: 'POST',
    body: JSON.stringify(body),
    signal,
    timeoutMs: 35_000,
  });
}

export async function synthesizeSpeech(
  body: { text: string; voice?: string; format?: 'mp3' | 'pcm'; speed?: number },
  signal?: AbortSignal,
): Promise<{ audio: ArrayBuffer; contentType: string }> {
  const deadline = AbortSignal.timeout(35_000);
  const combinedSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const response = await fetch(apiUrl('/inference/speak'), {
      method: 'POST',
      credentials: apiCredentials(),
      headers: mergeHeaders(),
      body: JSON.stringify(body),
      signal: combinedSignal,
    });
    if (response.status === 401) clearInferenceSessionToken();
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new ApiError(
        typeof data.error === 'string' ? data.error : `Voice playback failed (${response.status}).`,
        response.status,
        [],
        typeof data.code === 'string' ? data.code : undefined,
      );
    }
    const contentType = response.headers.get('content-type') || 'audio/mpeg';
    const audio = await response.arrayBuffer();
    return { audio, contentType };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (deadline.aborted && !signal?.aborted) {
      throw new ApiError('Voice playback timed out. Try again.', 504);
    }
    throw error;
  }
}

export async function submitFeedback(bundle: SharedFeedbackBundle): Promise<{
  submissionId: string;
  feedbackId: string;
  createdAt: string;
  bytes: number;
}> {
  const response = await fetch(apiUrl('/feedback'), {
    method: 'POST',
    credentials: apiCredentials(),
    headers: mergeHeaders(),
    body: JSON.stringify(bundle),
  });
  if (response.status === 401) clearInferenceSessionToken();
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(
      typeof data.error === 'string' ? data.error : `Unable to send feedback (${response.status}).`,
      response.status,
      [],
      typeof data.code === 'string' ? data.code : undefined,
    );
  }
  return data;
}
