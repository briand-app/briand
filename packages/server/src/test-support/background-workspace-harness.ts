import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import type { BackgroundJob, BackgroundJobKind } from '@briand/shared/background-jobs';
import { BriandProtocol } from '@briand/shared/briand-protocol';
import { findModule } from '@briand/shared/module-directory';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { BACKGROUND_CONTEXT_ID, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { BackgroundDwnStore } from '../background-dwn-store.js';
import { BackgroundJobRunner, JobWaitError } from '../background-job-runner.js';
import { BackgroundJobLedger } from '../background-jobs.js';
import { BackgroundWorkspace, type WorkspaceCoordinator } from '../background-workspace.js';
import { ConfidentialWorkerCoordinator } from '../confidential-worker-coordinator.js';
import type { InferenceProvider, InferenceRequest, InferenceResult } from '../inference.js';
import {
  DelegatedDwnSessionPool,
  resolveCatalogBundleFromEnbox,
  type SealedDelegatedSessionPayload,
} from '../mcp/stores/index.js';
import { MemoryMcpError } from '../mcp/server/types.js';
import { createBackgroundDwnHarness } from './background-dwn-harness.js';

export type BackgroundDwnHarness = Awaited<ReturnType<typeof createBackgroundDwnHarness>>;
type InferenceGenerateResult = Awaited<ReturnType<InferenceProvider['generate']>>;

const DEFAULT_USAGE = { promptTokens: 1, completionTokens: 1, totalTokens: 2 } as const;

export const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3WQAAAAASUVORK5CYII=';
export const TINY_PNG = Buffer.from(TINY_PNG_BASE64, 'base64');

export function execTool(
  input: Pick<InferenceRequest, 'tools' | 'signal'>,
  name: string,
  args: Record<string, unknown> = {},
  callId = name,
) {
  const tool = input.tools?.find(t => t.definition.function.name === name);
  assert.ok(tool, `expected tool ${name}`);
  return tool.execute(args, { signal: input.signal ?? new AbortController().signal, callId });
}

export function allowAllSafety(
  onCheck?: (input: { stage: string; content: unknown }) => void,
  model = 'guard',
): NonNullable<WorkspaceOptions['safety']> {
  return {
    async check(input) {
      onCheck?.({ stage: input.stage, content: input.content });
      return {
        allowed: true,
        categories: [],
        usage: { ...DEFAULT_USAGE },
        model,
        version: 'test',
        durationMs: 1,
      };
    },
  };
}

export function moduleAccessGate(
  gates: Record<string, { allowed: () => boolean; access?: 'read' | 'write' | 'delete'; label?: string }>,
): NonNullable<WorkspaceTestEnvOptions['executeBackgroundData']> {
  const entries = Object.entries(gates);
  return async (_owner, op, opts, fallback) => {
    const mod = 'module' in op ? op.module : undefined;
    if (mod && gates[mod] && !gates[mod].allowed()) {
      const gate = gates[mod];
      throw new JobWaitError('waiting_permission', 'CAPTURE_MODULE_ACCESS_REQUIRED', `Allow ${gate.label ?? mod}.`, {
        permissionRequest: { modules: [mod], access: gate.access ?? 'write' },
      });
    }
    const res = (await fallback(op, opts)) as BackgroundDataResult;
    if (op.operation !== 'status') return res;
    return {
      ...res,
      modules: res.modules?.filter(uri => entries.every(([m, g]) => uri !== m || g.allowed())),
    };
  };
}

export function inferenceResult(content: string, overrides: Partial<InferenceResult> = {}): InferenceResult {
  return {
    content,
    model: 'test-model',
    reasoningDetails: [],
    usage: { ...DEFAULT_USAGE },
    durationMs: 1,
    generationIds: [],
    finishReason: 'stop',
    toolRuns: [],
    ...overrides,
  };
}

export function generateResult(
  content: string,
  overrides: Partial<InferenceGenerateResult> = {},
): InferenceGenerateResult {
  return {
    content,
    reasoningDetails: [],
    usage: { ...DEFAULT_USAGE },
    finishReason: 'stop',
    ...overrides,
  };
}

export function createStubInference(
  options: {
    model?: string;
    models?: InferenceProvider['models'];
    generate?: InferenceProvider['generate'];
    run?: InferenceProvider['run'];
  } = {},
): InferenceProvider {
  return {
    model: options.model ?? 'test-model',
    ...(options.models ? { models: options.models } : {}),
    generate: options.generate ?? (async () => generateResult('{"modules":[]}')),
    run: options.run ?? (async () => inferenceResult('OK', { model: options.model ?? 'test-model' })),
  };
}

export async function until(
  predicate: () => boolean | Promise<boolean>,
  explain: string | (() => string) = 'expected condition',
  timeoutMs = 30_000,
  pollMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  const detail = typeof explain === 'function' ? explain() : explain;
  throw new Error(`Timed out waiting for ${detail}`);
}

export async function untilJob(
  ledger: BackgroundJobLedger,
  owner: string,
  jobId: string,
  targetStatus: string,
  options: number | { timeoutMs?: number; failOnUnexpectedWaiting?: boolean; pollMs?: number } = {},
): Promise<BackgroundJob> {
  const timeoutMs = typeof options === 'number' ? options : (options.timeoutMs ?? 30_000);
  const failOnUnexpectedWaiting = typeof options === 'number' ? false : (options.failOnUnexpectedWaiting ?? false);
  const pollMs = typeof options === 'number' ? 15 : (options.pollMs ?? 15);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = ledger.get(owner, jobId);
    if (job.status === targetStatus) return job;
    if (failOnUnexpectedWaiting) {
      if (job.status === 'failed' || (job.status.startsWith('waiting_') && targetStatus !== job.status)) {
        assert.fail(JSON.stringify(job));
      }
    } else if (['failed', 'succeeded', 'cancelled'].includes(job.status) && job.status !== targetStatus) {
      assert.fail(`Expected job ${jobId} to reach ${targetStatus}, got ${JSON.stringify(job)}`);
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  assert.fail(`Timed out waiting for ${jobId} -> ${targetStatus}: ${JSON.stringify(ledger.get(owner, jobId))}`);
}

type WorkspaceOptions = NonNullable<ConstructorParameters<typeof BackgroundWorkspace>[1]>;
type ExecuteOptions = { assertActive?: () => void; expiresAt?: () => number };

export interface WorkspaceTestEnvOptions {
  prefix?: string;
  secret?: string;
  startWithoutStock?: boolean;
  approveModules?: string[];
  now?: () => number;
  pollMs?: number;
  leaseMs?: number;
  kindTimeoutMs?: Partial<Record<BackgroundJobKind, number>>;
  jobTimeoutMs?: (job: BackgroundJob, input: unknown) => number | undefined;
  dwnMode?: 'store' | 'worker-runtime';
  autoSeal?: boolean;
  acquire?: (f: BackgroundDwnHarness) => BackgroundDwnHarness['acquire'];
  resolveBundle?: (module: string, f: BackgroundDwnHarness) => Promise<ProtocolBundle | undefined>;
  executeBackgroundData?: (
    owner: string,
    op: BackgroundDataOperation,
    options: ExecuteOptions | undefined,
    fallback: (op: BackgroundDataOperation, options?: ExecuteOptions) => Promise<unknown>,
  ) => Promise<unknown>;
  coordinatorOverrides?: Record<string, unknown>;
  workspace?: WorkspaceOptions;
  inference?: InferenceProvider;
}

export async function createWorkspaceTestEnv(options: WorkspaceTestEnvOptions = {}) {
  const prefix = options.prefix ?? 'ws';
  const secret = options.secret ?? `${prefix}-test-encryption-secret-at-least-32-bytes`;
  const f = await createBackgroundDwnHarness({
    startWithoutStock: options.startWithoutStock,
  });
  const owner = f.owner.did.uri;
  for (const id of options.approveModules ?? []) {
    await f.approveModule(findModule(id)!.bundle);
  }

  const dwnMode = options.dwnMode ?? 'store';
  let sessionPool: DelegatedDwnSessionPool | undefined;
  let sealedSession:
    | { grantGeneration: number; allowedProtocols: string[]; session: SealedDelegatedSessionPayload }
    | undefined;

  if (dwnMode === 'worker-runtime') {
    sessionPool = new DelegatedDwnSessionPool({
      didResolver: f.harness.agent.did,
      rpcClient: f.rpc,
      backgroundWrites: true,
      tempRootDir: join(f.dir, `${prefix}-pool`),
    });
  }

  const dwn =
    dwnMode === 'store'
      ? new BackgroundDwnStore({
          ownerDid: owner,
          path: join(f.dir, `${prefix}-outbox.sqlite`),
          acquire: options.acquire ? options.acquire(f) : f.acquire,
          resolveBundle: async module => {
            if (options.resolveBundle) return options.resolveBundle(module, f);
            return (
              internalWorkspaceBundle(module) ??
              (module === f.stockBundle.definition.module ? f.stockBundle : undefined) ??
              findModule(module)?.bundle ??
              PROTOCOL_CATALOG.find(bundle => bundle.definition.module === module)
            );
          },
        })
      : new BackgroundDwnStore({
          ownerDid: owner,
          path: join(f.dir, `${prefix}-worker-outbox.sqlite`),
          acquire: async (_op, verify = false) => {
            if (!sealedSession || !sessionPool) {
              throw new MemoryMcpError('Delegated DWN session missing.', 401, 'NO_DELEGATED_SESSION');
            }
            const handle = await sessionPool.acquireHandle(
              {
                ownerDid: owner,
                contextId: BACKGROUND_CONTEXT_ID,
                grantGeneration: sealedSession.grantGeneration,
                allowedProtocols: sealedSession.allowedProtocols,
                session: sealedSession.session,
                backgroundWrites: true,
              },
              { verify, retain: true },
            );
            return {
              enbox: handle.enbox,
              allowedModules: sealedSession.allowedProtocols,
              release: () => sessionPool!.releaseHandle(handle),
            };
          },
          resolveBundle: async (module, enbox) => {
            const internal = internalWorkspaceBundle(module);
            if (internal) return internal;
            return resolveCatalogBundleFromEnbox(enbox, module, true);
          },
        });

  let sealGeneration = 0;
  const sealSession = async (
    extraBundles: ProtocolBundle[] = [],
    permissions: string[] = ['read', 'write'],
    sealOpts?: { includeModuleRequests?: boolean },
  ) => {
    if (!sessionPool) throw new Error('sealSession requires dwnMode: "worker-runtime"');
    sealGeneration += 1;
    const includeModuleRequests = sealOpts?.includeModuleRequests ?? extraBundles.length > 0;
    const sessionPayload: SealedDelegatedSessionPayload = includeModuleRequests
      ? {
          ...f.sessionPayload,
          moduleRequests: [
            { module: BriandProtocol.definition, permissions: ['read', 'write', 'delete'] },
            ...extraBundles.map(b => ({ module: b.definition, permissions })),
          ] as SealedDelegatedSessionPayload['moduleRequests'],
        }
      : (f.sessionPayload as SealedDelegatedSessionPayload);
    await sessionPool.evictForConnector(owner, BACKGROUND_CONTEXT_ID);
    sealedSession = {
      grantGeneration: sealGeneration,
      allowedProtocols: [...f.allowedModules],
      session: sessionPayload,
    };
  };

  if (dwnMode === 'worker-runtime' && options.autoSeal !== false) {
    await sealSession();
  }

  const ledgerPath = join(f.dir, `${prefix}-jobs.sqlite`);
  let ledger = new BackgroundJobLedger({
    path: ledgerPath,
    secret,
    ...(options.now ? { now: options.now } : {}),
  });
  const runnerOptions = {
    pollMs: options.pollMs ?? 10,
    ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
    ...(options.kindTimeoutMs !== undefined ? { kindTimeoutMs: options.kindTimeoutMs } : {}),
    ...(options.jobTimeoutMs !== undefined ? { jobTimeoutMs: options.jobTimeoutMs } : {}),
  };
  let runner = new BackgroundJobRunner(ledger, runnerOptions);

  const defaultExecute = (op: BackgroundDataOperation, execOptions?: ExecuteOptions) =>
    dwn.execute(op, execOptions?.assertActive);

  const buildCoordinator = (
    activeLedger: BackgroundJobLedger,
    activeRunner: BackgroundJobRunner,
  ): WorkspaceCoordinator => {
    const base = new ConfidentialWorkerCoordinator({
      ownerDid: owner,
      executeDwn: (op, assertActive) => defaultExecute(op, { assertActive }),
      ...(options.now ? { now: options.now } : {}),
      pollMs: runnerOptions.pollMs,
    });
    // Reuse the persistent test ledger/runner (for reopenLedger tests) with ConfidentialWorkerCoordinator's purge/session semantics.
    void base.close();
    return {
      jobs: activeLedger,
      jobRunner: activeRunner,
      executeBackgroundData: async (reqOwner: string, op: BackgroundDataOperation, execOptions?: ExecuteOptions) =>
        (options.executeBackgroundData
          ? options.executeBackgroundData(reqOwner, op, execOptions, defaultExecute)
          : defaultExecute(op, execOptions)) as Promise<BackgroundDataResult>,
      appArtifact: async () => {
        throw new Error('appArtifact not configured in test coordinator.');
      },
      purgeOwner: async (ownerDid, input) => {
        const cleanRecordIds = [...new Set((input?.recordIds ?? []).filter(Boolean))];
        const cleanConvIds = [...new Set((input?.conversationIds ?? []).filter(Boolean))];
        if (cleanRecordIds.length > 0 || cleanConvIds.length > 0) {
          const jobIds = activeLedger.forgetSources(ownerDid, [...cleanRecordIds, ...cleanConvIds]);
          for (const id of jobIds) activeRunner.cancel(ownerDid, id);
          dwn.forget(cleanRecordIds, jobIds);
          return { ok: true as const, forgottenCount: jobIds.length, forgottenJobIds: jobIds };
        }
        const allJobIds = activeLedger.list(ownerDid, { limit: 10_000 }).map(job => job.id);
        const forgottenJobIds = allJobIds.length ? activeLedger.forgetSources(ownerDid, allJobIds) : [];
        for (const id of allJobIds) activeRunner.cancel(ownerDid, id);
        const combinedIds = [...new Set([...allJobIds, ...forgottenJobIds])];
        dwn.forget([], combinedIds);
        return { ok: true as const, forgottenCount: combinedIds.length, forgottenJobIds: combinedIds };
      },
      ...options.coordinatorOverrides,
    } as WorkspaceCoordinator;
  };

  let coordinator = buildCoordinator(ledger, runner);
  const workspaceOptions: WorkspaceOptions | undefined =
    options.workspace || options.inference
      ? { ...(options.inference ? { inference: options.inference } : {}), ...options.workspace }
      : undefined;
  const workspace = new BackgroundWorkspace(coordinator, workspaceOptions);

  return {
    f,
    owner,
    dwn,
    sealSession,
    ledgerPath,
    secret,
    workspace,
    get ledger() {
      return ledger;
    },
    get runner() {
      return runner;
    },
    get coordinator() {
      return coordinator;
    },
    createWorkspace: (wsOptions?: WorkspaceOptions) => new BackgroundWorkspace(coordinator, wsOptions),
    reopenLedger: async () => {
      await runner.close();
      ledger.close();
      ledger = new BackgroundJobLedger({
        path: ledgerPath,
        secret,
        ...(options.now ? { now: options.now } : {}),
      });
      runner = new BackgroundJobRunner(ledger, runnerOptions);
      coordinator = buildCoordinator(ledger, runner);
      return { ledger, runner, coordinator };
    },
    untilJob: (
      jobId: string,
      status: string,
      opts?: number | { timeoutMs?: number; failOnUnexpectedWaiting?: boolean; pollMs?: number },
    ) => untilJob(ledger, owner, jobId, status, opts),
    decideJobReviews: async (
      jobId: string,
      verdictOrMapper:
        | 'approved'
        | 'dismissed'
        | ((
            review: Awaited<ReturnType<BackgroundWorkspace['reviews']>>[number],
          ) => Parameters<BackgroundWorkspace['decideReviews']>[1][number]),
      requestId: string,
    ) => {
      const reviews = (await workspace.reviews(owner)).filter(r => r.jobId === jobId);
      const items = reviews.map(r =>
        typeof verdictOrMapper === 'function'
          ? verdictOrMapper(r)
          : {
              reviewId: r.reviewId,
              verdict: verdictOrMapper,
              ...(verdictOrMapper === 'approved' ? { data: r.candidate.data } : {}),
            },
      );
      await workspace.decideReviews(owner, items, requestId);
      return reviews;
    },
    runTurn: async (
      input: Record<string, unknown>,
      requestId: string,
      targetStatus = 'succeeded',
      opts: number | { timeoutMs?: number; failOnUnexpectedWaiting?: boolean; pollMs?: number } = 20_000,
    ) => {
      const job = workspace.submit(owner, 'assistant.turn', input, requestId);
      return untilJob(ledger, owner, job.id, targetStatus, opts);
    },
    cleanup: async () => {
      await runner.close();
      ledger.close();
      if (sessionPool) await sessionPool.close();
      dwn.close();
      await f.close();
    },
  };
}
