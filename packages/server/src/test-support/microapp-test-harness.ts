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
import { R2AppPublisher } from '../r2-app-publisher.js';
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
  { operation: 'build'; package: AppBuildPackage } | { operation: 'read'; appId: string; versionId: string };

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

export const MAP_CANVAS_TSX = `function MapCanvas() {
  const mapEl = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!mapEl.current) return;
    const map = L.map(mapEl.current).setView([25.7743, -80.1918], 12);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 }).addTo(map);
    L.circleMarker([25.7743, -80.1918], { radius: 8 }).addTo(map);
    return () => { map.remove(); };
  }, []);
  return <div ref={mapEl} className="map-canvas" />;
}`;

export const MAP_TABS_CSS = `
:root { --bg: #fbf8f2; --ink: #17182b; --card: #ffffff; }
:root[data-theme="dark"] { --bg: #12151f; --ink: #f3f0e8; --card: #1d2230; }
.app-shell { font-family: system-ui, sans-serif; padding: 20px; background: var(--bg); color: var(--ink); min-height: 100dvh; }
.splash-screen { font-family: system-ui, sans-serif; min-height: 100dvh; display: grid; place-content: center; gap: 12px; background: #14242b; color: #f7efe2; text-align: center; padding: 24px; }
header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; gap: 12px; flex-wrap: wrap; }
nav { display: flex; gap: 8px; }
li { background: var(--card); padding: 10px 12px; border-radius: 8px; margin-bottom: 8px; }
.map-canvas { width: 100%; height: 520px; border-radius: 12px; border: 1px solid #d5cebe; }
@media (max-width: 768px) { .app-shell { padding: 14px; } .map-canvas { height: 360px; } }
`;

export function createMapTabsBuildPackage(
  options: {
    appId?: string;
    permissions?: Array<'read' | 'write' | 'delete'>;
    dataSources?: AppBuildPackage['manifest']['dataSources'];
    tsx?: string;
    css?: string;
  } = {},
): AppBuildPackage {
  const bundle = findModule('tasks')!.bundle;
  const uri = bundle.definition.module;
  const defaultTsx = `import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { useEnboxConnection, useFeature, useStore } from '@enbox/react';
import { AppStore, appMeta } from './runtime';
${MAP_CANVAS_TSX}
export default function App() {
  const conn = useEnboxConnection();
  const app = useFeature(AppStore);
  const { records } = useStore(app.collection('${uri}', 'task'));
  const [tab, setTab] = useState<'list' | 'map'>('list');
  if (!conn.isConnected) {
    return (
      <main className="splash-screen">
        <h1>{appMeta.name}</h1><p>{appMeta.description}</p>
        <button type="button" onClick={() => void conn.connect()}>Connect wallet</button>
      </main>
    );
  }
  return (
    <main className="app-shell">
      <header>
        <h1>{appMeta.name}</h1>
        <nav>
          <button type="button" role="tab" aria-selected={tab === 'list'} onClick={() => setTab('list')}>List View</button>
          <button type="button" role="tab" aria-selected={tab === 'map'} onClick={() => setTab('map')}>Map View</button>
        </nav>
      </header>
      {tab === 'list' ? (
        <section><h2>Overview Stops ({records.length})</h2><ul>{records.map(r => <li key={r.record.id}>{String(r.value.title ?? r.record.id)}</li>)}</ul></section>
      ) : (
        <section><MapCanvas /></section>
      )}
    </main>
  );
}`;
  return makeBuildPackage({
    appId: options.appId ?? 'app-preview-shot-test',
    name: 'Trip Map Planner',
    description: 'Plan stops on a map and switch views.',
    modules: [{ bundle, paths: ['task'], permissions: options.permissions ?? ['read'] }],
    dataSources: options.dataSources ?? [
      {
        id: 'tiles',
        label: 'Esri ArcGIS World Topo Tiles',
        purpose: 'display interactive map tiles',
        url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
        format: 'text',
      },
    ],
    tsx: options.tsx ?? defaultTsx,
    css: options.css ?? MAP_TABS_CSS,
  });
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

interface MockR2Release {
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
    return req.operation === 'build' ? artifacts.build(req.package) : artifacts.read(req.appId, req.versionId);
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
    acquire: f => {
      if (!options.deleteAccess) return f.acquire;
      let handlePromise: ReturnType<typeof createDeleteEnabledAcquire> | undefined;
      return async () => {
        if (!deleteHandle) {
          handlePromise ??= createDeleteEnabledAcquire(f, options.deleteAccess);
          deleteHandle = await handlePromise;
        }
        return deleteHandle.acquire();
      };
    },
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
      useBwrap: false,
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
