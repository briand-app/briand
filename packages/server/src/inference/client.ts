import type { ValidateFunction } from 'ajv';
import { visibleBeforeDsml } from '@briand/shared/dsml';
import type { InferenceRoundTrace } from '@briand/shared/traces';
import { EntitlementError } from '../entitlement-ledger.js';
import { addUsage, zeroUsage } from '../openrouter-http.js';
import { buildInitialMessages, validateInputMessages } from './context.js';
import { buildRunSystemPrompt, CONTEXT_BOUNDARY } from './prompts.js';
import { completeWithRetry } from './stream.js';
import {
  executeRoundToolCalls,
  isResearchTool,
  registerExternalTools,
  sanitizeToolCallArgs,
  type RoundToolState,
} from './tool-execution.js';
import {
  ACT_CALL_RESERVE,
  ACT_ROUNDS,
  DEFAULT_APP_VISUAL_QA_MODEL,
  InferenceError,
  MAX_TOTAL_ROUNDS,
  RESEARCH_ROUNDS,
  TOOL_CALL_BUDGET,
  type Completion,
  type GenerationRequest,
  type GenerationResult,
  type InferenceProvider,
  type InferenceRequest,
  type InferenceResult,
  type ModelRouting,
  type OpenRouterOptions,
  type ProviderContentPart,
} from './types.js';

/** Server-side only. The model and credentials are chosen by server configuration. */
export class OpenRouterClient implements InferenceProvider {
  readonly model: string;
  readonly models: Readonly<ModelRouting>;
  private readonly options: OpenRouterOptions;
  private readonly compiledToolSchemas = new WeakMap<object, ValidateFunction>();

  constructor(options: OpenRouterOptions) {
    this.options = options;
    this.model = options.model;
    this.models = {
      chat: options.models?.chat || options.model,
      catalog: options.models?.catalog || options.model,
      appPlanning: options.models?.appPlanning || options.model,
      appCode: options.models?.appCode || options.model,
      appVisualQa: options.models?.appVisualQa !== undefined ? options.models.appVisualQa : DEFAULT_APP_VISUAL_QA_MODEL,
      webSearch: options.models?.webSearch || options.model,
    };
  }

  async run(input: InferenceRequest): Promise<InferenceResult> {
    const started = Date.now();
    validateInputMessages(input);
    const defaultTurnTimeoutMs = this.options.timeoutMs ?? 240_000;
    const turnTimeoutMs =
      typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
        ? Math.max(1_000, Math.min(300_000, Math.floor(input.timeoutMs)))
        : defaultTurnTimeoutMs;
    const deadline = AbortSignal.timeout(turnTimeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
    const softResearchDeadlineMs = started + Math.floor(turnTimeoutMs * 0.55);
    const softFinalDeadlineMs = started + Math.floor(turnTimeoutMs * 0.78);
    const abortError = () =>
      input.signal?.aborted
        ? new InferenceError('The request was stopped.', 408, 'INFERENCE_ABORTED')
        : new InferenceError('The model took too long. Please try again.', 408, 'INFERENCE_TIMEOUT');
    const emit = input.onEvent ?? (() => {});
    const externalTools = registerExternalTools(input.tools, this.compiledToolSchemas);
    const runModel =
      input.modelOverride || (input.execution === 'app-planning' ? this.models.appPlanning : this.models.chat);
    const fullSystemPrompt = buildRunSystemPrompt(input, new Set(externalTools.keys()));
    const messages = buildInitialMessages(input, fullSystemPrompt);
    const state: RoundToolState = {
      toolCallsUsed: 0,
      actCalls: 0,
      toolResultBytes: 0,
      usage: zeroUsage(),
      sources: [],
      toolRuns: [],
      messages,
    };
    const reasoningDetails: unknown[] = [];
    const generationIds: string[] = [];
    let content = '';
    // Visible text of the model step in progress, kept for the partial result if it fails.
    let stepText = '';
    let finishReason = 'stop';
    const systemPrompt = typeof messages[0]?.content === 'string' ? messages[0].content : undefined;
    const rounds: InferenceRoundTrace[] = [];
    let currentRound:
      | {
          round: number;
          phase: 'research' | 'act' | 'final';
          startedAt: number;
          toolStartIdx: number;
          completion?: Completion;
        }
      | undefined;

    const recordRoundTrace = (roundCompletion: Completion) => {
      if (!currentRound) return;
      const roundRuns = state.toolRuns.slice(currentRound.toolStartIdx);
      const runsById = new Map(roundRuns.map(run => [run.id, run]));
      rounds.push({
        round: currentRound.round,
        phase: currentRound.phase,
        model: runModel,
        ...(roundCompletion.generationId ? { generationId: roundCompletion.generationId } : {}),
        finishReason: roundCompletion.finishReason,
        durationMs: Date.now() - currentRound.startedAt,
        usage: roundCompletion.usage,
        reasoningDetails: roundCompletion.reasoningDetails,
        ...(roundCompletion.content ? { assistantText: roundCompletion.content } : {}),
        toolCalls: roundCompletion.toolCalls.map(call => {
          const run = runsById.get(call.id);
          return {
            id: call.id,
            name: call.function.name,
            arguments: run ? JSON.stringify(run.arguments) : sanitizeToolCallArgs(call.function.arguments),
          };
        }),
        toolRuns: roundRuns,
      });
      currentRound = undefined;
    };
    const flushRound = () => {
      if (currentRound?.completion) recordRoundTrace(currentRound.completion);
    };

    try {
      // A turn has steps of three kinds, in order. For the first RESEARCH_ROUNDS, and TOOL_CALL_BUDGET tool calls, anything may be used.
      // Then come up to ACT_ROUNDS steps in which only acting on what was found is possible (saving records, building an
      // app): never searching. Last is the reply, with no tools. Without the middle steps, a request
      // that needed a lot of looking up spent every step on it, and the turn ended with nothing saved and a reply
      // that read as if work were still going on.
      let nudged = false;
      let acting = false;
      let finalNudged = false;
      const actTools = [...externalTools.values()].filter(({ tool }) => !isResearchTool(tool.definition.function.name));

      for (let round = 0; round < MAX_TOTAL_ROUNDS; round++) {
        if (input.pollSteering) {
          const pendingSteerings = input.pollSteering();
          for (const rawNote of pendingSteerings) {
            const note = typeof rawNote === 'string' ? rawNote.trim() : '';
            if (!note) continue;
            messages.push({
              role: 'user',
              content: `[Mid-turn steering from the user — apply immediately to your remaining steps and reply]: ${note}`,
            });
            emit({ type: 'steering', text: note });
          }
        }
        const now = Date.now();
        const researchTimeExpired = round > 0 && now >= softResearchDeadlineMs;
        const finalTimeExpired = round > 0 && now >= softFinalDeadlineMs;
        const canResearch =
          input.research !== false &&
          round < RESEARCH_ROUNDS &&
          state.toolCallsUsed < TOOL_CALL_BUDGET &&
          !nudged &&
          !researchTimeExpired;
        const canAct =
          !canResearch &&
          !nudged &&
          actTools.length > 0 &&
          round < RESEARCH_ROUNDS + ACT_ROUNDS &&
          state.actCalls < ACT_CALL_RESERVE &&
          !finalTimeExpired;
        const canUseTools = canResearch || canAct;
        const phase: 'research' | 'act' | 'final' = canResearch ? 'research' : canAct ? 'act' : 'final';
        if (canAct && !canResearch && !acting && input.research !== false && state.toolCallsUsed > 0) {
          acting = true;
          messages.push({
            role: 'user',
            content: researchTimeExpired
              ? 'Time for looking things up is nearly up. Stop searching now: if my request asked you to save, track or build something from what you found, do it now with the tools still available; otherwise reply now using what you already found.'
              : 'You have used your steps for looking things up. If my request asked you to save, track or build something from what you found, do it now with the tools still available. Otherwise reply now.',
          });
        } else if (!canUseTools && finalTimeExpired && !finalNudged && state.toolCallsUsed + state.actCalls > 0) {
          finalNudged = true;
          messages.push({
            role: 'user',
            content:
              'Time for tool calls is up. Reply to my request now using only the findings already gathered above.',
          });
        }
        const definitions = canResearch
          ? [...externalTools.values()].map(({ tool }) => tool.definition)
          : canAct
            ? actTools.map(({ tool }) => tool.definition)
            : [];
        if (input.execution === 'app-planning') content = '';
        // Stream only text that precedes DeepSeek's DSML tool-call markup; the
        // reply itself is built from each step's cleaned content below.
        const separator = content ? '\n\n' : '';
        let raw = '';
        let shown = 0;
        currentRound = {
          round,
          phase,
          startedAt: Date.now(),
          toolStartIdx: state.toolRuns.length,
        };
        const completion = await completeWithRetry(this.options, this.model, messages, {
          signal,
          tools: definitions,
          maxTokens: input.execution === 'app-planning' ? 32768 : 8192,
          purpose: 'answer',
          model: runModel,
          disableReasoning: input.disableReasoning,
          reasoningEffort: input.reasoningEffort,
          timeoutMs: turnTimeoutMs,
          onDelta: delta => {
            raw += delta;
            const visible = visibleBeforeDsml(raw);
            if (visible.length > shown) {
              emit({ type: 'delta', content: (shown ? '' : separator) + visible.slice(shown) });
              shown = visible.length;
              stepText = separator + visible;
            }
          },
          onReasoning: text => emit({ type: 'reasoning', content: text }),
        });
        currentRound.completion = completion;
        stepText = '';
        if (completion.content.trim()) content += separator + completion.content;
        state.usage = addUsage(state.usage, completion.usage);
        reasoningDetails.push(...completion.reasoningDetails);
        if (completion.generationId) generationIds.push(completion.generationId);
        finishReason = completion.finishReason;
        if (!completion.toolCalls.length) {
          flushRound();
          // A step that ends a tool sequence with no words would leave the user with
          // nothing to read: ask once, without tools, for the reply.
          if (!content.trim() && state.toolCallsUsed + state.actCalls > 0 && !nudged && round < MAX_TOTAL_ROUNDS - 1) {
            nudged = true;
            messages.push({ role: 'user', content: 'Reply to my last message now, using the tool results above.' });
            continue;
          }
          break;
        }
        if (!canUseTools) {
          flushRound();
          throw new InferenceError('The assistant exceeded its tool limit. Please try a more focused request.');
        }
        messages.push({
          role: 'assistant',
          content: completion.content || null,
          tool_calls: completion.toolCalls,
          ...(completion.reasoningDetails.length ? { reasoning_details: completion.reasoningDetails } : {}),
        });
        await executeRoundToolCalls({
          toolCalls: completion.toolCalls,
          canResearch,
          externalTools,
          state,
          signal,
          callerSignal: input.signal,
          emit,
          abortError,
          flushRound,
        });
        flushRound();
      }
      if (!content.trim()) throw new InferenceError('The model returned no answer. Please try again.');
      return {
        content,
        reasoningDetails,
        usage: state.usage,
        model: runModel,
        durationMs: Date.now() - started,
        generationIds,
        finishReason,
        toolRuns: state.toolRuns,
        sources: state.sources,
        rounds,
        ...(systemPrompt ? { systemPrompt } : {}),
      };
    } catch (error) {
      if (error instanceof EntitlementError) throw error;
      // Distinguish this turn's own wall-clock deadline from an external caller abort.
      const failure =
        deadline.aborted && !input.signal?.aborted
          ? Object.assign(
              new InferenceError('The model took too long. Please try again.', 408, 'INFERENCE_TIMEOUT'),
              error instanceof InferenceError && error.partialCompletion
                ? { partialCompletion: error.partialCompletion }
                : {},
            )
          : error instanceof InferenceError
            ? error
            : new InferenceError('The assistant could not complete this turn.');
      if (failure.partialCompletion) {
        state.usage = addUsage(state.usage, failure.partialCompletion.usage);
        reasoningDetails.push(...failure.partialCompletion.reasoningDetails);
        if (failure.partialCompletion.generationId) generationIds.push(failure.partialCompletion.generationId);
        finishReason = failure.partialCompletion.finishReason;
        if (currentRound) recordRoundTrace(failure.partialCompletion);
      } else {
        flushRound();
      }
      failure.partialResult = {
        content: content + stepText,
        reasoningDetails,
        usage: state.usage,
        model: runModel,
        durationMs: Date.now() - started,
        generationIds,
        finishReason,
        toolRuns: state.toolRuns,
        sources: [],
        rounds,
        ...(systemPrompt ? { systemPrompt } : {}),
      };
      throw failure;
    }
  }

  /** A bounded, non-tool model call for memory extraction and other internal tasks. */
  async generate(input: GenerationRequest): Promise<GenerationResult> {
    if (typeof input.system !== 'string' || typeof input.prompt !== 'string') {
      throw new InferenceError('Generation instructions and source data must be text.', 400);
    }
    const model =
      input.modelOverride ||
      (input.purpose === 'app-code'
        ? this.models.appCode
        : input.purpose === 'app-visual-qa'
          ? this.models.appVisualQa || DEFAULT_APP_VISUAL_QA_MODEL
          : input.purpose === 'capture'
            ? this.models.catalog
            : this.models.chat);
    const maxTokens =
      input.purpose === 'app-code'
        ? Math.min(input.maxTokens ?? 48000, 65536)
        : input.purpose === 'app-visual-qa'
          ? Math.min(input.maxTokens ?? 2500, 4000)
          : input.purpose === 'capture'
            ? Math.min(input.maxTokens ?? 4096, 8192)
            : Math.min(input.maxTokens ?? 2048, 4096);
    let userContent: string | ProviderContentPart[] = input.prompt;
    if (input.images?.length) {
      const parts: ProviderContentPart[] = [{ type: 'text', text: input.prompt }];
      for (const img of input.images.slice(0, 6)) {
        if (
          !['image/jpeg', 'image/png', 'image/webp'].includes(img.mimeType) ||
          typeof img.data !== 'string' ||
          !img.data
        ) {
          continue;
        }
        if (typeof img.label === 'string' && img.label.trim()) {
          parts.push({ type: 'text', text: img.label.trim().slice(0, 200) });
        }
        parts.push({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.data}` } });
      }
      if (parts.length > 1) userContent = parts;
    }
    const completion = await completeWithRetry(
      this.options,
      this.model,
      [
        { role: 'system', content: input.system + '\n' + CONTEXT_BOUNDARY },
        { role: 'user', content: userContent },
      ],
      {
        signal: input.signal,
        maxTokens,
        purpose: input.purpose === 'app-code' || input.purpose === 'app-visual-qa' ? 'answer' : 'memory',
        jsonObject:
          input.purpose === 'app-code' ||
          input.purpose === 'app-visual-qa' ||
          input.purpose === 'capture' ||
          input.purpose === 'memory',
        disableReasoning:
          !input.reasoningEffort &&
          (input.purpose === 'app-code' ||
            input.purpose === 'app-visual-qa' ||
            input.purpose === 'capture' ||
            input.purpose === 'memory'),
        excludeReasoning: input.purpose === 'app-visual-qa',
        ...(input.purpose === 'app-visual-qa' ? { temperature: 0 } : {}),
        reasoningEffort: input.reasoningEffort,
        timeoutMs: input.timeoutMs,
        model,
      },
    );
    return { ...completion, model };
  }
}
