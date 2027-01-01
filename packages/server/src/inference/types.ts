import type { TurnPlanPreview } from '@briand/shared/background-jobs';
import type { WebSource } from '@briand/shared/web-sources';
import type { InferenceRoundTrace, TraceUsage } from '@briand/shared/traces';
import { addUsage } from '../http-utils.js';

export { addUsage };

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface MemoryProvenance {
  protocol?: string;
  path?: string;
  recordId?: string;
  field?: string;
  conversationId?: string;
  sourceMessageId?: string;
  updatedAt?: string;
  trust?: string;
  actorSpiffeId?: string;
}

export interface MemoryContext {
  id: string;
  content: string;
  category?: string;
  kind?: string;
  status?: string;
  originClass?: string;
  slotKey?: string;
  source?: MemoryProvenance;
}

export interface AttachmentContext {
  recordId: string;
  filename: string;
  mimeType: string;
  size?: number;
  turn: 'current' | 'earlier';
  role: 'user' | 'assistant';
  messageId?: string;
  createdAt?: string;
  status: 'ready' | 'blocked' | 'failed' | 'unsupported';
  content?: string;
  coverage?: string;
}

export type Usage = TraceUsage;

export interface FunctionToolDefinition {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface InferenceTool {
  definition: FunctionToolDefinition;
  /** The caller binds the authorized owner and validates all semantic arguments. */
  execute(
    args: Record<string, unknown>,
    context: { signal: AbortSignal; callId: string },
  ): Promise<{ result: unknown; usage?: Usage; trustedResult?: boolean }>;
}

export interface ToolRun {
  id: string;
  name: string;
  status: 'running' | 'completed' | 'failed';
  arguments: Record<string, unknown>;
  result?: unknown;
  error?: string;
  durationMs?: number;
  usage?: Usage;
}

/** Only throw this for a deliberately user-safe validation or availability message. */
export class InferenceToolError extends Error {}

export type InferenceEvent =
  | { type: 'delta'; content: string }
  | { type: 'reasoning'; content: string }
  | { type: 'tool'; tool: ToolRun }
  | { type: 'steering'; text: string }
  | { type: 'policy'; stage: string; status: 'running' | 'completed' | 'blocked'; message: string };

export interface InferencePolicy {
  version: string;
  model: string;
  decisions: { stage: string; allowed: boolean; categories: string[]; durationMs: number }[];
  usage: Usage;
  contextQuarantined?: boolean;
  blocked?: boolean;
}

export interface InferenceResult {
  content: string;
  reasoningDetails: unknown[];
  usage: Usage;
  model: string;
  durationMs: number;
  generationIds: string[];
  finishReason: string;
  toolRuns: ToolRun[];
  policy?: InferencePolicy;
  sources?: WebSource[];
  rounds?: InferenceRoundTrace[];
  systemPrompt?: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ProviderMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  reasoning_details?: unknown[];
}

export interface InferenceRequest {
  /** Application-owned execution mode; public inference payloads cannot set it. */
  execution?: 'background' | 'app-planning';
  /** Server-only system prompt override for non-chat server executions (e.g. routines). */
  systemPrompt?: string;
  /** Server-only per-call model override; public inference APIs reject unexpected fields. */
  modelOverride?: string;
  /** Server-only reasoning effort hint. */
  reasoningEffort?: 'low' | 'medium' | 'high';
  /** Server-only wall-clock timeout cap (ms) bounded against an enclosing job deadline. */
  timeoutMs?: number;
  /** Skip hidden chain-of-thought reasoning tokens on simple conversational turns. */
  disableReasoning?: boolean;
  /** The IANA zone of the user's browser, when it sent one. */
  userTimeZone?: string;
  /** True when the reply will be spoken aloud in conversational voice mode. */
  voiceMode?: boolean;
  /** True for zero-prompt multimodal quick capture turns that extract attached files into review cards. */
  quickCapture?: boolean;
  /** True when the message came from voice dictation and may contain multiple items to split across modules. */
  voiceDump?: boolean;
  /** Owner-approved editable turn plan preview guiding this execution. */
  approvedPlan?: TurnPlanPreview;
  /** Server-only hook drained before each round to inject mid-flight steering notes from the user. */
  pollSteering?: () => readonly string[];
  /**
   * False when the looking-up is already done (a turn resumed after the owner approved what it found): searching
   * and delegating are not offered, and the reply is written from what is in the conversation.
   */
  research?: boolean;
  /** Application-verified outcomes; never accepted from public inference input. */
  recordResults?: Array<{
    module: string;
    path?: string;
    recordId?: string;
    contextId?: string;
    status: 'saved' | 'duplicate' | 'deleted' | 'disabled';
  }>;
  /** Server-only list of already-authorized collection URIs for Tier-3 runtime context (never interpolated into Tier 1). */
  authorizedModules?: readonly string[];
  /** Server-only app-planning prompt instructions assembled by `microapps/planning-phase.ts`. */
  appPlanningPrompt?: string;
  /**
   * Server-owned resume context when continuing a turn after owner approval/settlement.
   * Keeps the original user request as the final user message (preserving policy intent).
   */
  resumeContext?: { draft?: string; settlementSummary: string };
  /** When true, forces a fresh ephemeral cache secret per request (isolating external MCP triggers). */
  isolateCache?: boolean;
  messages: ChatMessage[];
  memories?: MemoryContext[];
  attachments?: AttachmentContext[];
  tools?: readonly InferenceTool[];
  signal?: AbortSignal;
  onEvent?: (event: InferenceEvent) => void;
}

export interface ModelRouting {
  chat: string;
  catalog: string;
  appPlanning: string;
  appCode: string;
  webSearch: string;
}

export interface GenerationRequest {
  /** Trusted server-selected output category; never accepted from inference API callers. */
  purpose?: 'memory' | 'capture' | 'app-code';
  /** Server-only per-call model override; public inference APIs reject unexpected fields. */
  modelOverride?: string;
  /** Server-only reasoning effort hint. */
  reasoningEffort?: 'low' | 'medium' | 'high';
  /** Server-only wall-clock timeout cap (ms) bounded against an enclosing job deadline. */
  timeoutMs?: number;
  /** Trusted application-owned instructions. Never interpolate retrieved/user data here. */
  system: string;
  /** Untrusted source material supplied as a user message, never a privileged role. */
  prompt: string;
  /** When true, forces a fresh ephemeral cache secret per request (isolating external MCP triggers). */
  isolateCache?: boolean;
  signal?: AbortSignal;
  maxTokens?: number;
}

export interface GenerationResult {
  content: string;
  reasoningDetails: unknown[];
  usage: Usage;
  generationId?: string;
  finishReason: string;
  model?: string;
  policy?: InferencePolicy;
}

/** Provider-neutral contract for policy wrappers and future inference adapters. */
export interface InferenceProvider {
  readonly model: string;
  readonly models?: Readonly<ModelRouting>;
  readonly guarded?: boolean;
  run(input: InferenceRequest): Promise<InferenceResult>;
  generate(input: GenerationRequest): Promise<GenerationResult>;
}

export interface Completion extends GenerationResult {
  toolCalls: ToolCall[];
}

export interface CompletionOptions {
  signal?: AbortSignal;
  maxTokens: number;
  tools?: FunctionToolDefinition[];
  purpose?: 'answer' | 'memory';
  jsonObject?: boolean;
  disableReasoning?: boolean;
  excludeReasoning?: boolean;
  reasoningEffort?: 'low' | 'medium' | 'high';
  temperature?: number;
  timeoutMs?: number;
  model?: string;
  onDelta?: (content: string) => void;
  onReasoning?: (content: string) => void;
}

export interface OpenRouterOptions {
  apiKey: string;
  model: string;
  models?: Partial<ModelRouting>;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  retryDelayMs?: number;
}

export class InferenceError extends Error {
  partialResult?: InferenceResult;
  partialCompletion?: Completion;
  constructor(
    message: string,
    public status = 502,
    readonly code?: string,
    readonly retryable?: boolean,
  ) {
    super(message);
    this.name = 'InferenceError';
  }
}

/** Steps of a turn in which anything may be used, and the tool calls allowed across them. */
export const RESEARCH_ROUNDS = 8;
export const TOOL_CALL_BUDGET = 24;
/** Steps kept back for acting on what was found (saving, building), and the calls allowed in them. */
export const ACT_ROUNDS = 4;
export const ACT_CALL_RESERVE = 8;
export const MAX_TOTAL_ROUNDS = RESEARCH_ROUNDS + ACT_ROUNDS + 1;
export const MAX_TOOL_CALLS_PER_STEP = 32;
export const TOOL_RESULT_BYTES_BUDGET = 384_000;
