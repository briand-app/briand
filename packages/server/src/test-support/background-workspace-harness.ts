import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { sealDelegatedSessionForMachine } from '@briand/shared/capability-contract';
import { findModule } from '@briand/shared/module-directory';
import { BriandProtocol } from '@briand/shared/protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { BACKGROUND_CONTEXT_ID, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { BackgroundDwnStore } from '../background-dwn-store.js';
import { BackgroundJobRunner } from '../background-job-runner.js';
import { BackgroundJobLedger } from '../background-jobs.js';
import { BackgroundWorkspace } from '../background-workspace.js';
import type { CloudCoordinator } from '../cloud-coordinator.js';
import type { InferenceProvider, InferenceResult } from '../inference.js';
import { WorkerMachineRuntime } from '../worker-machine-runtime.js';
import { createBackgroundDwnHarness } from './background-dwn-harness.js';

export type BackgroundDwnHarness = Awaited<ReturnType<typeof createBackgroundDwnHarness>>;
type InferenceGenerateResult = Awaited<ReturnType<InferenceProvider['generate']>>;

const DEFAULT_USAGE = { promptTokens: 1, completionTokens: 1, totalTokens: 2 } as const;

export function inferenceResult(content: string, overrides: Partial<InferenceResult> = {}): InferenceResult {
  return {
    content,
    model: 'test-model',
    reasoningDetails: [],
    usage: { ...DEFAULT_USAGE },
    durationMs: 1,
    subagents: [],
    generationIds: [],
    finishReason: 'stop',
    toolRuns: [],
    actions: [],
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
  canonicalStock?: boolean;
  approveModules?: string[];
  now?: () => number;
  pollMs?: number;
  leaseMs?: number;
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
    canonicalStock: options.canonicalStock,
  });
  const owner = f.owner.did.uri;
  for (const id of options.approveModules ?? []) {
    await f.approveModule(findModule(id)!.bundle);
  }

  const dwnMode = options.dwnMode ?? 'store';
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
      : undefined;

  const runtime =
    dwnMode === 'worker-runtime'
      ? new WorkerMachineRuntime({
          ownerDid: owner,
          machineId: `${prefix}-machine`,
          dataDir: join(f.dir, `${prefix}-worker`),
          useBwrap: false,
          dwnSessionPoolOptions: { didResolver: f.harness.agent.did, rpcClient: f.rpc },
        })
      : undefined;

  let sealGeneration = 0;
  const sealSession = async (
    extraBundles: ProtocolBundle[] = [],
    permissions: string[] = ['read', 'write'],
    sealOpts?: { includeModuleRequests?: boolean },
  ) => {
    if (!runtime) throw new Error('sealSession requires dwnMode: "worker-runtime"');
    sealGeneration += 1;
    const includeModuleRequests = sealOpts?.includeModuleRequests ?? extraBundles.length > 0;
    const sessionPayload = includeModuleRequests
      ? {
          ...f.sessionPayload,
          moduleRequests: [
            { module: BriandProtocol.definition, permissions: ['read', 'write', 'delete'] },
            ...extraBundles.map(b => ({ module: b.definition, permissions })),
          ],
        }
      : f.sessionPayload;
    const envelope = await sealDelegatedSessionForMachine({
      ownerDid: owner,
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: sealGeneration,
      machineId: runtime.machineId,
      machinePublicKeyJwk: (await runtime.getPublicKeys()).enclavePublicKeyJwk,
      sessionPayload,
    });
    await runtime.storeDelegatedReadSession({
      contextId: BACKGROUND_CONTEXT_ID,
      grantGeneration: sealGeneration,
      allowedProtocols: f.allowedModules,
      envelope,
    });
  };

  if (runtime && options.autoSeal !== false) {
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
  };
  let runner = new BackgroundJobRunner(ledger, runnerOptions);

  const defaultExecute = (op: BackgroundDataOperation, execOptions?: ExecuteOptions) =>
    runtime
      ? runtime.executeBackgroundData(op, execOptions?.expiresAt?.() ?? Date.now() + 60_000)
      : dwn!.execute(op, execOptions?.assertActive);

  const buildCoordinator = (activeLedger: BackgroundJobLedger, activeRunner: BackgroundJobRunner): CloudCoordinator =>
    ({
      jobs: activeLedger,
      jobRunner: activeRunner,
      executeBackgroundData: async (reqOwner: string, op: BackgroundDataOperation, execOptions?: ExecuteOptions) =>
        options.executeBackgroundData
          ? options.executeBackgroundData(reqOwner, op, execOptions, defaultExecute)
          : defaultExecute(op, execOptions),
      ...options.coordinatorOverrides,
    }) as unknown as CloudCoordinator;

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
    runtime,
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
    cleanup: async () => {
      await runner.close();
      ledger.close();
      if (runtime) await runtime.close();
      if (dwn) dwn.close();
      await f.close();
    },
  };
}
