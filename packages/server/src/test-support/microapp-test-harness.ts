import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeConnectApproval } from '@enbox/agent';
import { normalizeModuleRequests } from '@enbox/auth';
import type { AppArtifact, AppBuildPackage } from '@briand/shared/app-artifacts';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { BriandProtocol } from '@briand/shared/briand-protocol';
import { findModule, moduleFingerprintSource } from '@briand/shared/module-directory';
import { canonicalJson, protocolPaths, type ProtocolBundle } from '@briand/shared/record-schema';
import { BACKGROUND_CONTEXT_ID, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import type { BackgroundDwnStore } from '../background-dwn-store.js';
import type { BackgroundJobLedger } from '../background-jobs.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import type { InferenceProvider, InferenceResult } from '../inference.js';
import { DelegatedDwnSessionPool } from '../mcp/stores/index.js';
import { MicroAppArtifactStore } from '../microapp-artifacts.js';
import {
  createWorkspaceTestEnv,
  inferenceResult,
  until as waitUntil,
  untilJob,
  type BackgroundDwnHarness,
} from './background-workspace-harness.js';

export { waitUntil };

type BackgroundWorkspaceOptions = NonNullable<ConstructorParameters<typeof BackgroundWorkspace>[1]>;
type AppArtifactRequest =
  | { operation: 'build'; package: AppBuildPackage; versionId?: string; expectedDigest?: string }
  | { operation: 'read'; appId: string; versionId: string };

export const sha256Hex = (buf: Buffer | string): string => createHash('sha256').update(buf).digest('hex');

export const moduleFingerprint = (bundle: ProtocolBundle): string => sha256Hex(moduleFingerprintSource(bundle));

export async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

export function makeVerifiedSummary(views: ReadonlyArray<string> = ['desktop-overview', 'mobile-overview']) {
  return {
    status: 'verified' as const,
    structuralPassed: true,
    requiredViews: views.map(id => ({ id, completed: true })),
    timedOut: false,
  };
}

export const VERIFIED_SUMMARY = makeVerifiedSummary();

export const reply = (content: string, overrides: Partial<InferenceResult> = {}): InferenceResult =>
  inferenceResult(content, {
    model: 'test-app-builder',
    usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
    durationMs: 10,
    ...overrides,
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
  return untilJob(ledger, owner, id, status, { timeoutMs: timeout, failOnUnexpectedWaiting: true });
}

export function testInferenceModels(
  overrides: Partial<NonNullable<InferenceProvider['models']>> = {},
): NonNullable<InferenceProvider['models']> {
  return {
    chat: 'c',
    catalog: 'c',
    webSearch: 'c',
    appPlanning: 'p',
    appCode: 'code',
    ...overrides,
  };
}

export function minimalAppTsx(
  moduleUri: string,
  path: string,
  options: { heading?: string; extraImports?: string; extraBody?: string; extraJsx?: string } = {},
): string {
  const heading = options.heading !== undefined ? `<h1>${options.heading}</h1>` : '';
  const extraImports = options.extraImports ?? '';
  const extraBody = options.extraBody ?? '';
  const extraJsx = options.extraJsx ?? '';
  return `import React from 'react';${extraImports}import{useEnboxConnection,useFeature,useStore}from'@enbox/react';import{AppStore}from'./runtime';export default function App(){const conn=useEnboxConnection();const app=useFeature(AppStore);const col=app.collection('${moduleUri}','${path}');const{records}=useStore(col);${extraBody}return <main>${heading}{!conn.isConnected?<button onClick={()=>void conn.connect()}>Connect</button>:null}{records.length}${extraJsx}</main>}`;
}

export function minimalAppSource(
  moduleUri: string,
  path: string,
  options: { heading?: string; css?: string; extraImports?: string; extraBody?: string; extraJsx?: string } = {},
): { tsx: string; css: string } {
  return {
    tsx: minimalAppTsx(moduleUri, path, options),
    css: options.css ?? 'main{padding:16px}',
  };
}

export function simplePlanJson(options: {
  name: string;
  description?: string;
  outcome?: string;
  interactions?: Array<{ description: string; uses: Array<{ module: string; path: string; operation: string }> }>;
  uses?: Array<{ module: string; path: string; operation: string }>;
  dataSources?: Array<Record<string, unknown>>;
  design?: Record<string, unknown>;
}): string {
  const interactions = options.interactions ?? [{ description: `Use ${options.name}.`, uses: options.uses ?? [] }];
  return JSON.stringify({
    name: options.name,
    description: options.description ?? `${options.name} workspace.`,
    ...(options.design ? { design: options.design } : {}),
    dataSources: options.dataSources ?? [],
    workflow: {
      outcome: options.outcome ?? `Manage ${options.name}.`,
      interactions,
    },
  });
}

export interface BuildPackageModuleSpec {
  bundle: ProtocolBundle;
  paths: string[];
  permissions?: Array<'read' | 'write' | 'delete'>;
}

export function makeBuildPackage(options: {
  appId?: string;
  name?: string;
  description?: string;
  modules: ReadonlyArray<BuildPackageModuleSpec>;
  dataSources?: AppBuildPackage['manifest']['dataSources'];
  tsx: string;
  css?: string;
  requireWalletUi?: boolean;
  requiredWrites?: AppBuildPackage['requiredWrites'];
  fixtureDate?: string;
}): AppBuildPackage {
  return {
    manifest: {
      schemaVersion: 1,
      appId: options.appId ?? 'app-test-fixture',
      name: options.name ?? 'Test App',
      description: options.description ?? 'Test micro-app.',
      runtimeVersion: 1,
      bindings: options.modules.map(m => ({
        module: m.bundle.definition.module,
        fingerprint: moduleFingerprint(m.bundle),
        paths: m.paths,
        permissions: m.permissions ?? ['read'],
      })),
      dataSources: options.dataSources ?? [],
    },
    modules: options.modules.map(m => ({ ...m.bundle, paths: protocolPaths(m.bundle) })),
    ...(options.requireWalletUi !== undefined ? { requireWalletUi: options.requireWalletUi } : {}),
    ...(options.requiredWrites !== undefined ? { requiredWrites: options.requiredWrites } : {}),
    ...(options.fixtureDate !== undefined ? { fixtureDate: options.fixtureDate } : {}),
    source: { tsx: options.tsx, css: options.css ?? 'main{padding:16px}' },
  };
}

export function readArtifactFile(artifact: AppArtifact, path: string): string {
  const file = artifact.files.find(f => f.path === path);
  if (!file) throw new Error(`Artifact missing file: ${path}`);
  return Buffer.from(file.data, 'base64').toString('utf8');
}

export function readArtifactJson<T = any>(artifact: AppArtifact, path: string): T {
  return JSON.parse(readArtifactFile(artifact, path)) as T;
}

export async function writeArtifactFiles(dir: string, files: AppArtifact['files']): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const file of files) {
    const target = join(dir, file.path);
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, Buffer.from(file.data, 'base64'));
  }
}

export function sealArtifactFiles(rawFiles: ReadonlyArray<{ path: string; buf: Buffer }>) {
  const files = rawFiles.map(({ path, buf }) => ({
    path,
    sha256: sha256Hex(buf),
    size: buf.length,
    data: buf.toString('base64'),
  }));
  const digest = sha256Hex(canonicalJson(files.map(({ path, sha256, size }) => ({ path, sha256, size }))));
  return { files, digest };
}

export function makeStubPublisher(
  options: {
    onPublish?: (owner: string, artifact: AppArtifact, count: number) => Promise<void> | void;
    onUnpublish?: (owner: string, appId: string) => Promise<void> | void;
    publishedAt?: () => string;
    url?: (artifact: AppArtifact) => string;
    deploymentId?: (artifact: AppArtifact, count: number) => string;
  } = {},
) {
  let calls = 0;
  return {
    configured: true,
    get calls() {
      return calls;
    },
    publish: async (owner: string, artifact: AppArtifact) => {
      calls += 1;
      await options.onPublish?.(owner, artifact, calls);
      return {
        url: options.url ? options.url(artifact) : `https://${artifact.appId}.on.briand.app`,
        deploymentId: options.deploymentId
          ? options.deploymentId(artifact, calls)
          : `dep-${artifact.versionId.slice(0, 10)}`,
        publishedAt: options.publishedAt ? options.publishedAt() : new Date().toISOString(),
      };
    },
    ...(options.onUnpublish
      ? {
          unpublish: async (owner: string, appId: string) => {
            await options.onUnpublish!(owner, appId);
          },
        }
      : {}),
  };
}

async function createDeleteEnabledAcquire(
  f: BackgroundDwnHarness,
  options: { grantImmediately?: boolean; appName?: string } = {},
) {
  const owner = f.owner.did.uri;
  const upgradedPool = new DelegatedDwnSessionPool({
    didResolver: f.harness.agent.did,
    rpcClient: f.rpc,
    backgroundWrites: true,
    additionalModules: [{ module: BriandProtocol, permissions: ['read', 'write', 'delete'] }],
  });
  let upgradedSession: ReturnType<typeof f.acquire> | undefined;
  const grantDelete = async () => {
    const modules = [{ module: BriandProtocol, permissions: ['read', 'write', 'delete'] as const }];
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
    upgradedSession = upgradedPool
      .acquireHandle({
        ownerDid: owner,
        contextId: BACKGROUND_CONTEXT_ID,
        grantGeneration: 99,
        allowedProtocols: f.allowedModules,
        session: {
          ...f.sessionPayload,
          delegateGrants: [...f.sessionPayload.delegateGrants, ...next.delegateGrants!],
          sessionRevocations: [...f.sessionPayload.sessionRevocations, ...(next.sessionRevocations ?? [])],
        },
      })
      .then(handle => ({ enbox: handle.enbox, allowedModules: f.allowedModules }));
  };
  if (options.grantImmediately) await grantDelete();
  return {
    acquire: () => upgradedSession ?? f.acquire(),
    grantDelete,
    close: () => upgradedPool.close(),
  };
}

interface MicroAppTestEnvOptions {
  prefix?: string;
  approveModules?: string[];
  deleteAccess?: { grantImmediately?: boolean; appName?: string };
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
  let deleteHandle: Awaited<ReturnType<typeof createDeleteEnabledAcquire>> | undefined;
  let artifacts: MicroAppArtifactStore | undefined;

  const defaultArtifact = (req: AppArtifactRequest): Promise<AppArtifact> => {
    if (!artifacts) throw new Error('Artifacts store is disabled in this test env.');
    return req.operation === 'build'
      ? artifacts.build(
          req.package,
          req.versionId || req.expectedDigest
            ? {
                ...(req.versionId ? { cacheVersionId: req.versionId } : {}),
                ...(req.expectedDigest ? { expectedDigest: req.expectedDigest } : {}),
              }
            : undefined,
        )
      : artifacts.read(req.appId, req.versionId);
  };

  const coordinatorOverrides: Record<string, unknown> = {};
  if (options.artifacts !== false || options.appArtifact) {
    coordinatorOverrides.appArtifact = async (reqOwner: string, req: AppArtifactRequest, signal?: AbortSignal) =>
      options.appArtifact ? options.appArtifact(reqOwner, req, signal, defaultArtifact) : defaultArtifact(req);
  }
  if (options.deleteAppArtifact && options.artifacts !== false) {
    coordinatorOverrides.deleteAppArtifact = async (reqOwner: string, appId: string) =>
      options.deleteAppArtifact!(reqOwner, appId, artifacts!);
  }

  const wsEnv = await createWorkspaceTestEnv({
    prefix,
    secret,
    approveModules: options.approveModules,
    acquire: options.deleteAccess ? () => () => deleteHandle!.acquire() : undefined,
    resolveBundle: async module => internalWorkspaceBundle(module) ?? findModule(module)?.bundle,
    executeBackgroundData: options.executeBackgroundData
      ? (reqOwner, op, execOptions, fallback) =>
          options.executeBackgroundData!(
            reqOwner,
            op,
            execOptions,
            (nextOp, assertActive) =>
              fallback(nextOp, assertActive ? { assertActive } : undefined) as ReturnType<
                BackgroundDwnStore['execute']
              >,
          )
      : undefined,
    coordinatorOverrides,
  });

  if (options.deleteAccess) {
    deleteHandle = await createDeleteEnabledAcquire(wsEnv.f, options.deleteAccess);
  }
  if (options.artifacts !== false) {
    artifacts = new MicroAppArtifactStore({
      rootDir: join(wsEnv.f.dir, `${prefix}-artifacts`),
      ...(options.capturePreviews !== undefined ? { capturePreviews: options.capturePreviews } : {}),
    });
  }

  return {
    f: wsEnv.f,
    owner: wsEnv.owner,
    dwn: wsEnv.dwn!,
    ledgerPath: wsEnv.ledgerPath,
    secret: wsEnv.secret,
    artifacts,
    get ledger() {
      return wsEnv.ledger;
    },
    get runner() {
      return wsEnv.runner;
    },
    get coordinator() {
      return wsEnv.coordinator;
    },
    grantDelete: async () => {
      if (!deleteHandle) throw new Error('deleteAccess was not enabled on this test env.');
      await deleteHandle.grantDelete();
    },
    createWorkspace: (wsOptions: BackgroundWorkspaceOptions) => wsEnv.createWorkspace(wsOptions),
    reopenLedger: () => wsEnv.reopenLedger(),
    cleanup: async () => {
      if (deleteHandle) await deleteHandle.close();
      await wsEnv.cleanup();
    },
  };
}
