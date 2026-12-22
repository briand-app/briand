import assert from 'node:assert/strict';
import { join } from 'node:path';
import { executeConnectApproval } from '@enbox/agent';
import { normalizeModuleRequests } from '@enbox/auth';
import type { AppArtifact, AppBuildPackage } from '@briand/shared/app-artifacts';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { AppCacheProtocol } from '@briand/shared/briand-protocol';
import { AttachmentProtocol } from '@briand/shared/attachment-protocol';
import { findModule } from '@briand/shared/module-directory';
import { SessionProtocol } from '@briand/shared/session-protocol';
import {
  BACKGROUND_CONTEXT_ID,
  internalWorkspaceBundle,
  PersonalAppsProtocol,
  WorkspaceProtocol,
} from '@briand/shared/workspace-protocol';
import { BackgroundDwnStore } from '../background-dwn-store.js';
import { BackgroundJobRunner } from '../background-job-runner.js';
import { BackgroundJobLedger } from '../background-jobs.js';
import { BackgroundWorkspace } from '../background-workspace.js';
import type { CloudCoordinator } from '../cloud-coordinator.js';
import type { InferenceProvider, InferenceResult } from '../inference.js';
import { DelegatedDwnSessionPool } from '../mcp/delegated-dwn-store.js';
import { createDefaultLocalConnectorEntry } from '../mcp/mcp-server.js';
import { MicroAppArtifactStore } from '../microapp-artifacts.js';
import { R2AppPublisher } from '../r2-app-publisher.js';
import { WorkerSandboxManager } from '../worker-sandbox.js';
import { createBackgroundDwnHarness } from './background-dwn-harness.js';

export type BackgroundDwnHarness = Awaited<ReturnType<typeof createBackgroundDwnHarness>>;
export type BackgroundWorkspaceOptions = NonNullable<ConstructorParameters<typeof BackgroundWorkspace>[1]>;
export type AppArtifactRequest =
  { operation: 'build'; package: AppBuildPackage } | { operation: 'read'; appId: string; versionId: string };

export const reply = (content: string): InferenceResult => ({
  content,
  model: 'test-app-builder',
  reasoningDetails: [],
  usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
  durationMs: 10,
  subagents: [],
  generationIds: [],
  finishReason: 'stop',
  toolRuns: [],
  actions: [],
});

export const parsePlanningPayload = (messages: ReadonlyArray<{ content: string }>) => {
  const parts = messages.map(m => JSON.parse(m.content));
  const last = parts.at(-1) ?? {};
  return {
    modules: parts.flatMap(part => part.modules ?? []),
    clarifications: parts.flatMap(part => (part.clarification !== undefined ? [part.clarification] : [])),
    previousApp: parts.find(part => part.previousApp !== undefined)?.previousApp,
    repairDiagnostics: parts.find(part => part.repairDiagnostics !== undefined)?.repairDiagnostics,
    request: last.request,
    interactive: last.interactive,
  };
};

export async function until(ledger: BackgroundJobLedger, owner: string, id: string, status: string, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (ledger.get(owner, id).status !== status) {
    const job = ledger.get(owner, id);
    if (job.status === 'failed' || (job.status.startsWith('waiting_') && status !== job.status))
      assert.fail(JSON.stringify(job));
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${status}: ${JSON.stringify(job)}`);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

export function testInferenceModels(
  overrides: Partial<NonNullable<InferenceProvider['models']>> = {},
): NonNullable<InferenceProvider['models']> {
  return {
    chat: 'c',
    catalog: 'c',
    specialist: 'c',
    webSearch: 'c',
    appPlanning: 'p',
    appCode: 'code',
    appVisualQa: null,
    ...overrides,
  };
}

export function minimalAppTsx(
  moduleUri: string,
  path: string,
  options: { heading?: string; extraImports?: string; extraBody?: string } = {},
): string {
  const heading = options.heading !== undefined ? `<h1>${options.heading}</h1>` : '';
  const extraImports = options.extraImports ?? '';
  const extraBody = options.extraBody ?? '';
  return `import React from 'react';${extraImports}import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const{records}=useStore(app.collection('${moduleUri}','${path}'));${extraBody}return <main>${heading}{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}</main>}`;
}

export function minimalAppSource(
  moduleUri: string,
  path: string,
  options: { heading?: string; css?: string; extraImports?: string; extraBody?: string } = {},
): { tsx: string; css: string } {
  return {
    tsx: minimalAppTsx(moduleUri, path, options),
    css: options.css ?? 'main{padding:16px}',
  };
}

export async function createDeleteEnabledAcquire(
  f: BackgroundDwnHarness,
  options: { includeAppCache?: boolean; grantImmediately?: boolean; appName?: string } = {},
) {
  const owner = f.owner.did.uri;
  const upgradedPool = new DelegatedDwnSessionPool({
    didResolver: f.harness.agent.did,
    rpcClient: f.rpc,
    backgroundWrites: true,
    additionalModules: [
      { module: WorkspaceProtocol, permissions: ['read', 'write'] },
      { module: PersonalAppsProtocol, permissions: ['read', 'write', 'delete'] },
      { module: SessionProtocol, permissions: ['read', 'write'] },
      { module: AttachmentProtocol, permissions: ['read'] },
    ],
  });
  let upgradedSession: ReturnType<typeof f.acquire> | undefined;
  const grantDelete = async () => {
    const modules = [
      { module: PersonalAppsProtocol, permissions: ['read', 'write', 'delete'] as const },
      ...(options.includeAppCache
        ? [{ module: AppCacheProtocol, permissions: ['read', 'write', 'delete'] as const }]
        : []),
    ];
    const next = await executeConnectApproval({
      agent: f.harness.agent,
      providerDid: owner,
      transport: 'relay',
      verifiedRequesterOrigin: 'https://briand.pages.dev',
      request: {
        appName: options.appName ?? 'Delete app access',
        delegateDid: f.sessionPayload.delegatePortableDid.uri,
        permissionRequests: normalizeModuleRequests(modules),
      },
    });
    const upgradedEntry = await createDefaultLocalConnectorEntry({
      ownerDid: owner,
      clientId: BACKGROUND_CONTEXT_ID,
      allowedProtocols: f.allowedModules,
    });
    upgradedEntry.entryId = BACKGROUND_CONTEXT_ID;
    upgradedEntry.grantGeneration = 99;
    const payload = {
      ...f.sessionPayload,
      entryId: BACKGROUND_CONTEXT_ID,
      clientId: BACKGROUND_CONTEXT_ID,
      grantGeneration: 99,
      allowedProtocols: f.allowedModules,
      allowedMemoryScopes: ['*'],
      delegateGrants: [...f.sessionPayload.delegateGrants, ...next.delegateGrants!],
      sessionRevocations: [...f.sessionPayload.sessionRevocations, ...(next.sessionRevocations ?? [])],
      sealedAt: new Date().toISOString(),
    };
    upgradedSession = upgradedPool
      .acquireHandle(upgradedEntry, payload)
      .then(handle => ({ enbox: handle.enbox, allowedModules: f.allowedModules }));
  };
  if (options.grantImmediately) await grantDelete();
  return {
    acquire: () => upgradedSession ?? f.acquire(),
    grantDelete,
    close: () => upgradedPool.close(),
  };
}

export interface MockR2Release {
  state: 'active' | 'deleted';
  generation: number;
  versionId: string;
  deploymentId: string;
  html: string;
  body?: unknown;
}

export function createMockR2Publisher(options: {
  path: string;
  ownershipSecret?: string;
  tombstoneOnDelete?: boolean;
  onBeforePut?: (slug: string, signal?: AbortSignal | null) => Promise<void>;
}) {
  const releases = new Map<string, MockR2Release>();
  let deleteCalls = 0;
  const publisher = new R2AppPublisher({
    path: options.path,
    hostApiUrl: 'http://apps-host.briand.internal',
    publicDomain: 'on.briand.app',
    ownershipSecret: options.ownershipSecret ?? 'mock-r2-pub-secret-minimum-32-bytes-ok',
    fetch: async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const metaMatch = /^\/releases\/([^/]+)\/meta$/.exec(url.pathname);
      if (metaMatch && method === 'GET') {
        const slug = decodeURIComponent(metaMatch[1]!);
        const cur = releases.get(slug);
        if (!cur) return new Response('Not found', { status: 404 });
        if (cur.state === 'deleted')
          return Response.json({ error: 'Deleted', state: 'deleted', generation: cur.generation }, { status: 404 });
        return Response.json({ slug, ...cur }, { status: 200 });
      }
      const match = /^\/releases\/([^/]+)$/.exec(url.pathname);
      if (!match) return new Response('Not found', { status: 404 });
      const slug = decodeURIComponent(match[1]!);
      if (method === 'HEAD') return new Response(null, { status: releases.has(slug) ? 200 : 404 });
      if (method === 'DELETE') {
        deleteCalls += 1;
        if (options.tombstoneOnDelete) {
          const gen = Number(url.searchParams.get('generation') || '1');
          releases.set(slug, { state: 'deleted', generation: gen, versionId: '', deploymentId: '', html: '' });
          return Response.json({ ok: true, slug, deleted: 1, generation: gen });
        }
        const existed = releases.delete(slug);
        return Response.json({ ok: true, slug, deleted: existed ? 1 : 0 }, { status: existed ? 200 : 404 });
      }
      if (method === 'PUT') {
        await options.onBeforePut?.(slug, init?.signal);
        const body = JSON.parse(String(init?.body ?? '{}'));
        const cur = releases.get(slug);
        if (
          cur &&
          (cur.generation > body.generation || (cur.state === 'deleted' && cur.generation >= body.generation))
        ) {
          return Response.json(
            { ok: false, code: 'RELEASE_SUPERSEDED', currentGeneration: cur.generation, state: cur.state },
            { status: 409 },
          );
        }
        const gen = Number(body.generation ?? 1);
        const deploymentId = body.hostingDigest
          ? `${slug}-g${gen}-${String(body.hostingDigest).slice(0, 8)}`
          : `${slug}-dep1`;
        const htmlFile = (body.files as Array<{ path: string; base64: string }> | undefined)?.find(
          file => file.path === 'index.html',
        );
        releases.set(slug, {
          state: 'active',
          generation: gen,
          versionId: String(body.versionId ?? ''),
          deploymentId,
          html: htmlFile ? Buffer.from(htmlFile.base64, 'base64').toString('utf8') : '',
          body,
        });
        return Response.json({
          ok: true,
          slug,
          deploymentId,
          publishedAt: body.publishedAt,
          generation: body.generation,
        });
      }
      return new Response('Method Not Allowed', { status: 405 });
    },
  });
  return {
    publisher,
    releases,
    get deleteCalls() {
      return deleteCalls;
    },
    close: () => publisher.close(),
  };
}

export interface MicroAppTestEnvOptions {
  prefix?: string;
  canonicalStock?: boolean;
  approveModules?: string[];
  deleteAccess?: { includeAppCache?: boolean; grantImmediately?: boolean; appName?: string };
  artifacts?: boolean;
  capturePreviews?: boolean;
  secret?: string;
  executeBackgroundData?: (
    owner: string,
    op: BackgroundDataOperation,
    options: { assertActive?: () => void } | undefined,
    fallback: (op: BackgroundDataOperation, assertActive?: () => void) => ReturnType<BackgroundDwnStore['execute']>,
  ) => ReturnType<BackgroundDwnStore['execute']>;
  appArtifact?: (
    owner: string,
    req: AppArtifactRequest,
    signal: AbortSignal | undefined,
    fallback: (req: AppArtifactRequest) => Promise<AppArtifact>,
  ) => Promise<AppArtifact>;
  deleteAppArtifact?: (owner: string, appId: string, artifacts: MicroAppArtifactStore) => Promise<void>;
}

export async function createMicroAppTestEnv(options: MicroAppTestEnvOptions = {}) {
  const prefix = options.prefix ?? 'microapp';
  const secret = options.secret ?? `${prefix}-test-secret-minimum-32-bytes-ok!`;
  const f = await createBackgroundDwnHarness({ canonicalStock: options.canonicalStock });
  const owner = f.owner.did.uri;
  for (const id of options.approveModules ?? []) {
    await f.approveModule(findModule(id)!.bundle);
  }
  const deleteHandle = options.deleteAccess ? await createDeleteEnabledAcquire(f, options.deleteAccess) : undefined;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, `${prefix}-dwn.sqlite`),
    acquire: deleteHandle ? deleteHandle.acquire : f.acquire,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
  });
  const ledgerPath = join(f.dir, `${prefix}-jobs.sqlite`);
  let ledger = new BackgroundJobLedger({ path: ledgerPath, secret });
  let runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const sandbox =
    options.artifacts === false
      ? undefined
      : new WorkerSandboxManager({ lotsBaseDir: join(f.dir, `${prefix}-lots`), useBwrap: false });
  const artifacts =
    sandbox === undefined
      ? undefined
      : new MicroAppArtifactStore({
          rootDir: join(f.dir, `${prefix}-artifacts`),
          sandbox,
          ...(options.capturePreviews !== undefined ? { capturePreviews: options.capturePreviews } : {}),
        });

  const defaultArtifact = (req: AppArtifactRequest): Promise<AppArtifact> => {
    if (!artifacts) throw new Error('Artifacts store is disabled in this test env.');
    return req.operation === 'build' ? artifacts.build(req.package) : artifacts.read(req.appId, req.versionId);
  };
  const buildCoordinator = (activeLedger: BackgroundJobLedger, activeRunner: BackgroundJobRunner): CloudCoordinator => {
    const base: Record<string, unknown> = {
      jobs: activeLedger,
      jobRunner: activeRunner,
      executeBackgroundData: async (
        reqOwner: string,
        op: BackgroundDataOperation,
        execOptions?: { assertActive?: () => void },
      ) =>
        options.executeBackgroundData
          ? options.executeBackgroundData(reqOwner, op, execOptions, (nextOp, assertActive) =>
              dwn.execute(nextOp, assertActive),
            )
          : dwn.execute(op, execOptions?.assertActive),
    };
    if (artifacts || options.appArtifact) {
      base.appArtifact = async (reqOwner: string, req: AppArtifactRequest, signal?: AbortSignal) =>
        options.appArtifact ? options.appArtifact(reqOwner, req, signal, defaultArtifact) : defaultArtifact(req);
    }
    if (options.deleteAppArtifact && artifacts) {
      base.deleteAppArtifact = async (reqOwner: string, appId: string) =>
        options.deleteAppArtifact!(reqOwner, appId, artifacts);
    }
    return base as unknown as CloudCoordinator;
  };
  let coordinator = buildCoordinator(ledger, runner);

  return {
    f,
    owner,
    dwn,
    ledgerPath,
    secret,
    sandbox,
    artifacts,
    get ledger() {
      return ledger;
    },
    get runner() {
      return runner;
    },
    get coordinator() {
      return coordinator;
    },
    grantDelete: async () => {
      if (!deleteHandle) throw new Error('deleteAccess was not enabled on this test env.');
      await deleteHandle.grantDelete();
    },
    createWorkspace: (wsOptions: BackgroundWorkspaceOptions) => new BackgroundWorkspace(coordinator, wsOptions),
    reopenLedger: async () => {
      await runner.close();
      ledger.close();
      ledger = new BackgroundJobLedger({ path: ledgerPath, secret });
      runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
      coordinator = buildCoordinator(ledger, runner);
      return { ledger, runner, coordinator };
    },
    cleanup: async () => {
      await runner.close();
      if (deleteHandle) await deleteHandle.close();
      ledger.close();
      dwn.close();
      await f.close();
    },
  };
}
