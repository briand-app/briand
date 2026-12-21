import { randomUUID } from 'node:crypto';
import Ajv from 'ajv';
import { InferenceToolError, type InferenceTool } from './inference.js';
import { BROWSER_TOOL_DEFINITIONS } from '@briand/shared/inference-tools';
import type { ProtocolAction } from '@briand/shared/record-schema';

type ToolReply = { result: unknown; actions?: ProtocolAction[] };
type Pending = {
  resolve: (reply: ToolReply) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  abort: () => void;
  signal: AbortSignal;
};
type Turn = {
  id: string;
  principal: string;
  ownerKey?: string;
  controller: AbortController;
  pending: Map<string, Pending>;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
};
const validator = new Ajv({ strict: false, allErrors: false });
const toolValidators = new Map(
  BROWSER_TOOL_DEFINITIONS.map(tool => [tool.function.name, validator.compile(tool.function.parameters)]),
);
export class TurnError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** RAM-only continuations. Context, tool replies and credentials never persist.
 * Each callback is bound to the authenticated browser key and stream lifetime. */
export class InferenceTurns {
  private turns = new Map<string, Turn>();
  constructor(
    private timeoutMs = 240_000,
    private toolTimeoutMs = 60_000,
  ) {}
  start(principal: string, emit: (event: unknown) => void, ownerKey?: string) {
    if (this.turns.size >= 24) throw new TurnError(503, 'The inference service is busy. Please retry shortly.');
    for (const existing of this.turns.values()) {
      if (existing.principal === principal) throw new TurnError(409, 'A reply is already running for this browser.');
      if (ownerKey !== undefined && existing.ownerKey === ownerKey)
        throw new TurnError(409, 'A reply is already running for this account.');
    }
    const turn: Turn = {
      id: randomUUID(),
      principal,
      ...(ownerKey !== undefined ? { ownerKey } : {}),
      controller: new AbortController(),
      pending: new Map(),
      expiresAt: Date.now() + this.timeoutMs,
    };
    this.turns.set(turn.id, turn);
    const timeout = setTimeout(() => this.close(turn.id), this.timeoutMs);
    timeout.unref();
    turn.timer = timeout;
    const tools: InferenceTool[] = BROWSER_TOOL_DEFINITIONS.map(definition => ({
      definition,
      execute: async (args, context) => {
        context.signal.throwIfAborted();
        if (!this.turns.has(turn.id)) throw new InferenceToolError('This inference turn has ended.');
        if (!toolValidators.get(definition.function.name)!(args))
          throw new InferenceToolError('Invalid browser tool arguments.');
        const callId = randomUUID();
        return new Promise<ToolReply>((resolve, reject) => {
          const abort = () =>
            this.reject(turn, callId, new InferenceToolError('The browser tool request was stopped.'));
          const isFleetRun = ['fleet_run_worker', 'fleet_run_workflow', 'fleet_spawn_worker'].includes(
            definition.function.name,
          );
          const timeoutMs = isFleetRun
            ? Math.max(this.toolTimeoutMs, 120_000)
            : definition.function.name === 'attachment_inspect'
              ? Math.max(this.toolTimeoutMs, 90_000)
              : this.toolTimeoutMs;
          const timer = setTimeout(
            () =>
              this.reject(
                turn,
                callId,
                new InferenceToolError('The browser did not return the requested data in time.'),
              ),
            timeoutMs,
          );
          timer.unref();
          turn.pending.set(callId, { resolve, reject, timer, abort, signal: context.signal });
          context.signal.addEventListener('abort', abort, { once: true });
          // GuardedInferenceProvider already approved this name/argument pair. The
          // browser still validates its own registry, owner and wallet capabilities.
          try {
            emit({ type: 'tool_request', turnId: turn.id, callId, name: definition.function.name, arguments: args });
          } catch {
            abort();
          }
        });
      },
    }));
    return {
      id: turn.id,
      signal: turn.controller.signal,
      tools,
      finish: () => {
        clearTimeout(timeout);
        this.close(turn.id);
      },
    };
  }
  private reject(turn: Turn, callId: string, error: Error) {
    const pending = turn.pending.get(callId);
    if (!pending) return;
    turn.pending.delete(callId);
    clearTimeout(pending.timer);
    pending.signal.removeEventListener('abort', pending.abort);
    pending.reject(error);
  }
  submit(principal: string, turnId: string, input: unknown) {
    const turn = this.turns.get(turnId);
    if (!turn || turn.principal !== principal || turn.expiresAt < Date.now())
      throw new TurnError(404, 'Inference turn not found.');
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new TurnError(400, 'A browser tool result is required.');
    const value = input as Record<string, unknown>;
    if (
      Object.keys(value).some(key => !['callId', 'result', 'actions'].includes(key)) ||
      typeof value.callId !== 'string' ||
      !Object.hasOwn(value, 'result')
    )
      throw new TurnError(400, 'Invalid browser tool result.');
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 64_000)
      throw new TurnError(413, 'The browser tool result is too large.');
    if (
      value.actions !== undefined &&
      (!Array.isArray(value.actions) ||
        value.actions.length > 5 ||
        value.actions.some(
          action =>
            !action ||
            typeof action !== 'object' ||
            typeof action.id !== 'string' ||
            typeof action.protocolId !== 'string' ||
            !['protocol_install', 'record_prepare', 'worker_proposal'].includes(action.type),
        ))
    )
      throw new TurnError(400, 'Invalid browser review actions.');
    const pending = turn.pending.get(value.callId);
    if (!pending) throw new TurnError(409, 'This browser tool result is no longer pending.');
    turn.pending.delete(value.callId);
    clearTimeout(pending.timer);
    pending.signal.removeEventListener('abort', pending.abort);
    // The policy wrapper treats these submitted results as untrusted and screens
    // them before continuing inference or exposing their proposed actions.
    pending.resolve({ result: value.result, ...(value.actions ? { actions: value.actions as ProtocolAction[] } : {}) });
  }
  close(id: string) {
    const turn = this.turns.get(id);
    if (!turn) return;
    this.turns.delete(id);
    if (turn.timer) clearTimeout(turn.timer);
    turn.controller.abort();
    for (const callId of [...turn.pending.keys()])
      this.reject(turn, callId, new InferenceToolError('The inference turn ended.'));
  }
  closeAll() {
    for (const id of [...this.turns.keys()]) this.close(id);
  }
  get size() {
    return this.turns.size;
  }
}
