import type { AttachmentRef } from '@briand/shared/attachments';
export type { UsageMetric, UsageResponse } from '@briand/shared/usage';
import type { WebSource } from '@briand/shared/web-sources';
import type { ActorProvenance } from '@briand/shared/capability-contract';
import type { MemoryEvidence, MemoryKind, MemoryOriginClass, MemoryStatus } from '@briand/shared/memory';
import type {
  AppCodeAttemptTrace,
  AppPlanningAttemptTrace,
  InferenceRoundTrace,
  TraceErrorInfo,
  TracePolicyAudit,
  TraceToolRun,
  TurnPassTrace,
} from '@briand/shared/traces';
export interface ConversationDraftIds {
  conversation: string;
  userMessage: string;
  assistantMessage: string;
}

import { assertConfidentialUrlAllowed, isConfidentialMode, PRIVATE_API_ORIGIN } from './confidential/config';

const rawApiOrigin = import.meta.env
  ? import.meta.env.VITE_API_ORIGIN || import.meta.env.VITE_PUBLIC_API_ORIGIN
  : undefined;
const defaultApiOrigin = isConfidentialMode()
  ? PRIVATE_API_ORIGIN
  : typeof window !== 'undefined' &&
      typeof window.location?.hostname === 'string' &&
      /(?:^|\.)briand\.app$/i.test(window.location.hostname)
    ? 'https://api.briand.app'
    : '';
export const API_BASE = (rawApiOrigin || defaultApiOrigin || '').trim().replace(/\/+$/, '');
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
  keyLockerReady?: boolean;
  version?: string;
  authenticated?: boolean;
  principal?: string;
  expiresAt?: string;
  model?: string;
  models?: Partial<ModelRouting>;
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
  validFrom?: string;
  effectiveUntil?: string;
  provenance?: ActorProvenance;
  sourceConversationId?: string;
  sourceMessageId?: string;
  pendingSync?: boolean;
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
  buildModels?: { appPlanning: string; appCode: string };
  status?: string;
  finishReason?: string;
  generationIds?: string[];
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number; cost?: number };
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
  extractedCount?: number;
  savedCount?: number;
  reviewIds?: string[];
  receiptIds?: string[];
  error?: TraceErrorInfo;
  memoryError?: string;
  sources?: WebSource[];
  pendingSync?: boolean;
}

import type {
  AccountDwnNodeStatus,
  AccountEntitlementOverview,
  AccountOverviewResponse,
} from '@briand/shared/account-overview';
export type { AccountDwnNodeStatus, AccountEntitlementOverview, AccountOverviewResponse };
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
export async function api<T>(
  path: string,
  options?: RequestInit & { timeoutMs?: number; fallbackError?: string },
): Promise<T> {
  const isLogout = path === '/auth/logout';
  const { timeoutMs, fallbackError, ...init } = options ?? {};
  const deadline = timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined;
  const signal = deadline && init.signal ? AbortSignal.any([init.signal, deadline]) : (deadline ?? init.signal);
  try {
    let response: Response, body: any;
    try {
      const targetUrl = apiUrl(path);
      assertConfidentialUrlAllowed(targetUrl, init.method ?? 'GET');
      response = await fetch(targetUrl, {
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
        body.error || fallbackError || `Request failed (${response.status}). Please try again.`,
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

export interface SpeechTranscriptionResponse {
  text: string;
  model: string;
  durationSeconds?: number;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number; cost?: number };
}
