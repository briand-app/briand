import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import type { BackgroundJob, BackgroundJobKind } from '@briand/shared/background-jobs';
import { BRIAND_PROTOCOL_URI, BriandProtocol } from '@briand/shared/briand-protocol';
import {
  buildConnectorSpiffeId,
  type ConnectorMemoryScope,
  type ConnectorRegistrationEntry,
  DEFAULT_CONNECTOR_MEMORY_SCOPES,
  ownerDidHash,
} from '@briand/shared/capability-contract';
import type { MemoryRecord } from '@briand/shared/memory';
import type { McpConnectedProfile } from '@briand/shared/profile-identity';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { syntheticAccountProof } from '@briand/shared/synthetic-account';
import { internalWorkspaceBundle, WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { DwnPermissionGrant, EnboxUserAgent, executeConnectApproval } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { Enbox } from '@enbox/api';
import {
  type ConnectRequest,
  ConnectProvider,
  createConnectVerificationHandshake,
  parseWalletConnectUri,
  postRelayHandshake,
} from '@enbox/connect';
import { X25519 } from '@enbox/crypto';
import { ProfileModule } from '@enbox/modules';
import type { Express } from 'express';
import { createApp, type AppOptions } from '../app.js';
import { BackgroundDwnStore } from '../background-dwn-store.js';
import { BackgroundJobRunner } from '../background-job-runner.js';
import { BackgroundJobLedger } from '../background-jobs.js';
import { BackgroundWorkspace, type BackgroundWorkspaceOptions } from '../background-workspace.js';
import type { CloudCoordinator } from '../cloud-coordinator.js';
import { InferenceAuth } from '../inference-auth.js';
import { MemoryMcpServer } from '../mcp/server/index.js';
import type { McpModuleRecord, McpSessionRecord, MemoryMcpDataStore } from '../mcp/server/types.js';
import {
  type MachineDelegatedReadOperation,
  queryMemoriesWithCoverageFromEnbox,
  queryProfileFromEnbox,
  queryPurgedDigestsWithCoverageFromEnbox,
  querySessionsPageFromEnbox,
} from '../mcp/stores/index.js';
import type { MemorySemanticIndex } from '../memory-embeddings.js';
import { SAFETY_POLICY_VERSION, type SafetyChecker } from '../safety-classifier.js';
import { DEFAULT_OAUTH_SCOPES } from '../wallet-oauth/connect-controller.js';
import { mintTokenPair } from '../wallet-oauth/issuer/token-grants.js';
import type { OAuthIssuerOptions, TokenResponse } from '../wallet-oauth/issuer/types.js';
import type { OAuthIssuer } from '../wallet-oauth/oidc-issuer.js';
import { OAuthIssuer as OAuthIssuerClass } from '../wallet-oauth/oidc-issuer.js';
import { createBackgroundDwnHarness, createInProcessDwnRpc } from './background-dwn-harness.js';
import { createStubInference, generateResult } from './background-workspace-harness.js';
import { pkceChallenge, startHttpServer } from './http-test-harness.js';
import { InMemoryMcpStore } from './in-memory-mcp-store.js';

type BackgroundDwnHarness = Awaited<ReturnType<typeof createBackgroundDwnHarness>>;

export const DEFAULT_TEST_ORIGIN = 'http://127.0.0.1:5173';
export const DEFAULT_TEST_MASTER_KEY = 'mcp-test-harness-master-key-32-bytes-ok!';

export async function createDefaultLocalConnectorEntry(input: {
  ownerDid: string;
  clientId: string;
  displayName?: string;
  allowedProtocols?: string[];
  moduleAccess?: Record<string, 'read' | 'write'>;
  allowedMemoryScopes?: ConnectorMemoryScope[];
  grantedScopes?: string[];
}): Promise<ConnectorRegistrationEntry> {
  const hash = await ownerDidHash(input.ownerDid);
  const nowIso = new Date().toISOString();
  return {
    entryId: `local-conn-${input.clientId}`,
    ownerDid: input.ownerDid,
    spiffeId: buildConnectorSpiffeId(hash, input.clientId),
    clientId: input.clientId,
    displayName: input.displayName || input.clientId,
    allowedProtocols: input.allowedProtocols ?? [BRIAND_PROTOCOL_URI],
    ...(input.moduleAccess ? { moduleAccess: input.moduleAccess } : {}),
    allowedMemoryScopes: input.allowedMemoryScopes ?? [...DEFAULT_CONNECTOR_MEMORY_SCOPES],
    ...(input.grantedScopes ? { grantedScopes: input.grantedScopes } : {}),
    grantGeneration: 1,
    defaultTtlSeconds: 300,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export async function issueTestAccessToken(
  issuer: OAuthIssuer,
  input: { entry: ConnectorRegistrationEntry; resource: string; scope?: string },
): Promise<TokenResponse> {
  const scope =
    input.scope ?? (input.entry.grantedScopes?.length ? input.entry.grantedScopes : DEFAULT_OAUTH_SCOPES).join(' ');
  return mintTokenPair(issuer, {
    ownerDid: input.entry.ownerDid,
    entry: input.entry,
    resource: input.resource,
    scope,
    grantFamilyId: `gf-${randomUUID()}`,
  });
}

export function extractConsentCookie(res: Response): string {
  const setCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];
  for (const raw of setCookies) {
    const pair = raw.split(';')[0]?.trim() ?? '';
    if (pair.startsWith('briand_oauth_consent=')) return pair;
  }
  return '';
}

export function parseAuthorizePageHtml(
  res: Response,
  html: string,
): { txId: string; walletUri: string; consentCsrf: string; cookie: string } {
  const parseJsVar = (name: string): string => {
    const m = html.match(new RegExp(`var ${name} = ("(?:\\\\.|[^"\\\\])*");`));
    return m ? (JSON.parse(m[1]!) as string) : '';
  };
  const txId = parseJsVar('txId') || html.match(/action="\/oauth\/authorize\/([^/"]+)\/verify"/)?.[1] || '';
  const walletUri = parseJsVar('walletUri');
  const consentCsrf = parseJsVar('consentCsrf') || html.match(/name="consent_csrf"[^>]*value="([^"]*)"/)?.[1] || '';
  const cookie = extractConsentCookie(res);
  return { txId, walletUri, consentCsrf, cookie };
}

export function createMcpFixtureInference() {
  return createStubInference({
    model: 'fixture',
    generate: async () => generateResult('{}'),
    run: async () => {
      throw new Error('unused');
    },
  });
}

export function createMockSafety(
  shouldBlock: (serialized: string, content: unknown) => boolean | Promise<boolean> = () => false,
  reason = 'blocked',
): SafetyChecker {
  return {
    async check(input) {
      const blocked = await shouldBlock(JSON.stringify(input.content), input.content);
      return {
        allowed: !blocked,
        ...(blocked ? { reason } : {}),
        categories: blocked ? ['prompt-injection'] : [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        model: 'test-safety',
        version: SAFETY_POLICY_VERSION,
        durationMs: 1,
      };
    },
  };
}

/**
 * Lightweight in-memory BackgroundWorkspace stub backed by a real SQLite-in-memory
 * `BackgroundJobLedger`, for MCP unit tests exercising `memory_propose` / `conversation_sync`
 * without standing up a full Enbox DWN.
 */
export function createStubBackgroundWorkspace(options?: {
  secret?: string;
  now?: () => number;
  onSubmit?: (job: BackgroundJob, input: unknown, deduplicated: boolean) => void;
}): {
  workspace: BackgroundWorkspace;
  ledger: BackgroundJobLedger;
  close: () => void;
} {
  const ledger = new BackgroundJobLedger({
    path: ':memory:',
    secret: options?.secret ?? DEFAULT_TEST_MASTER_KEY,
    ...(options?.now ? { now: options.now } : {}),
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 60_000 });
  const workspace = {
    coordinator: {
      jobs: ledger,
      jobRunner: {
        tick: () => {},
        cancel: (ownerDid: string, jobId: string) => runner.cancel(ownerDid, jobId),
        close: () => runner.close(),
      },
    },
    submit(
      ownerDid: string,
      kind: BackgroundJobKind,
      input: unknown,
      requestId: string,
      origin?: BackgroundJob['origin'],
      parentId?: string,
    ): BackgroundJob {
      const idempotencyKey = `${kind}:${requestId}`;
      const existing = ledger.findByIdempotencyKey(ownerDid, idempotencyKey);
      const job = ledger.enqueue({
        ownerDid,
        kind,
        title: kind,
        input,
        idempotencyKey,
        origin,
        parentId,
      });
      options?.onSubmit?.(job, input, Boolean(existing));
      return job;
    },
  } as unknown as BackgroundWorkspace;
  return {
    workspace,
    ledger,
    close: () => {
      void runner.close();
      ledger.close();
    },
  };
}

/**
 * Real `BackgroundWorkspace` backed by `InMemoryMcpStore.moduleRecords` in memory (no DWN),
 * exercising production `readConnectorRecords` (temporal bounds, cursors, `files/v1`, semantic search).
 */
export function createInMemoryBackgroundWorkspace(
  store: InMemoryMcpStore,
  options?: {
    entry?: ConnectorRegistrationEntry | (() => ConnectorRegistrationEntry | undefined);
    semanticIndex?: MemorySemanticIndex;
    now?: () => number;
  },
): { workspace: BackgroundWorkspace; ledger: BackgroundJobLedger; close: () => void } {
  const resolveEntry = () => (typeof options?.entry === 'function' ? options.entry() : options?.entry);
  const ledger = new BackgroundJobLedger({
    path: ':memory:',
    secret: DEFAULT_TEST_MASTER_KEY,
    ...(options?.now ? { now: options.now } : {}),
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 60_000 });
  const toRow = (r: McpModuleRecord) => ({
    id: r.id,
    path: r.path,
    data: structuredClone(r.data),
    updatedAt: r.updatedAt,
    parentContextId: r.parentContextId,
    dataCid: r.dataCid,
  });
  const matches = (r: McpModuleRecord, req: { module: string; path?: string; parentContextId?: string }) =>
    r.protocol === req.module &&
    (!req.path || r.path === req.path) &&
    (!req.parentContextId || r.parentContextId === req.parentContextId);
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    close: () => runner.close(),
    evictMachineDelegatedSession: async () => undefined,
    resolveOwnerEnclaveKey: async () => undefined,
    executeBackgroundData: async (_owner: string, req: BackgroundDataOperation) => {
      if (req.operation === 'read-record') {
        const hit = store.moduleRecords.find(r => r.id === req.recordId && matches(r, req));
        return hit ? { record: toRow(hit) } : {};
      }
      if (req.operation === 'query') {
        const rows = store.moduleRecords.filter(r => matches(r, req));
        const offset = typeof req.cursor === 'number' ? req.cursor : 0;
        const slice = rows.slice(offset, offset + Math.max(1, req.limit ?? 50));
        const nextOffset = offset + slice.length;
        return { records: slice.map(toRow), ...(nextOffset < rows.length ? { cursor: nextOffset } : {}) };
      }
      return {};
    },
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, {
    semanticIndex: options?.semanticIndex,
    now: options?.now,
    connectorAccess: {
      approveConnectorModules: () => undefined,
      connectorModuleAccess: (_owner, _actorId, _lineage, module) => {
        const entry = resolveEntry();
        const access = entry?.moduleAccess?.[module];
        return {
          name: entry?.displayName ?? 'Test Client',
          read: Boolean(access),
          write: access === 'write',
          grantedScopes: entry?.grantedScopes,
        };
      },
    },
  });
  return {
    workspace,
    ledger,
    close: () => {
      void runner.close();
      ledger.close();
    },
  };
}

/**
 * Parameterized in-memory `MemoryMcpServer` context eliminating repeated
 * `InMemoryMcpStore` + connector entry + `BackgroundWorkspace` + `OAuthIssuer` wiring.
 */
export async function createInMemoryMcpTestContext(options?: {
  ownerDid?: string;
  clientId?: string;
  displayName?: string;
  allowedProtocols?: string[];
  moduleAccess?: Record<string, 'read' | 'write'>;
  allowedMemoryScopes?: ConnectorMemoryScope[];
  grantedScopes?: string[];
  memories?: MemoryRecord[];
  purgedDigests?: Iterable<string>;
  sessions?: McpSessionRecord[];
  moduleRecords?: McpModuleRecord[];
  profile?: McpConnectedProfile;
  background?: 'none' | 'stub' | 'in-memory' | BackgroundWorkspace;
  withIssuer?: boolean;
  masterKey?: string;
  semanticIndex?: MemorySemanticIndex;
  safety?: SafetyChecker;
  siteOrigin?: string;
  versionSecret?: string;
  production?: boolean;
  maxWritesPerMinute?: number;
  searchBudgetMs?: number;
  now?: () => number;
  onSubmit?: (job: BackgroundJob, input: unknown, deduplicated: boolean) => void;
}) {
  const ownerDid = options?.ownerDid ?? 'did:jwk:mcp-test-owner';
  const clientId = options?.clientId ?? 'mcp-test-client';
  const store = new InMemoryMcpStore({
    memories: options?.memories,
    purgedDigests: options?.purgedDigests,
    sessions: options?.sessions,
    moduleRecords: options?.moduleRecords,
    profile: options?.profile,
  });

  let issuer: OAuthIssuer | undefined;
  let currentEntry: ConnectorRegistrationEntry;
  if (options?.withIssuer) {
    issuer = new OAuthIssuerClass({ masterKey: options.masterKey ?? DEFAULT_TEST_MASTER_KEY, now: options.now });
    currentEntry = await issuer.connectController.upsertConnectorEntry({
      ownerDid,
      clientId,
      displayName: options.displayName ?? clientId,
      allowedProtocols: options.allowedProtocols ?? [BRIAND_PROTOCOL_URI],
      allowedMemoryScopes: options.allowedMemoryScopes ?? ['*'],
      grantedScopes: options.grantedScopes,
    });
    for (const access of ['read', 'write'] as const) {
      const mods = Object.entries(options.moduleAccess ?? {})
        .filter(([, a]) => a === access)
        .map(([m]) => m);
      if (mods.length) {
        issuer.connectController.approveConnectorModules(
          ownerDid,
          currentEntry.spiffeId,
          currentEntry.grantGeneration,
          mods,
          access,
        );
      }
    }
    currentEntry = issuer.connectController.getConnectorById(currentEntry.entryId) ?? currentEntry;
  } else {
    currentEntry = await createDefaultLocalConnectorEntry({
      ownerDid,
      clientId,
      displayName: options?.displayName,
      allowedProtocols: options?.allowedProtocols,
      moduleAccess: options?.moduleAccess,
      allowedMemoryScopes: options?.allowedMemoryScopes,
      grantedScopes: options?.grantedScopes,
    });
  }

  const getEntry = () => (issuer ? issuer.connectController.getConnectorById(currentEntry.entryId) : currentEntry);
  const bgMode = options?.background ?? 'in-memory';
  const bg =
    bgMode === 'stub'
      ? createStubBackgroundWorkspace({ now: options?.now, onSubmit: options?.onSubmit })
      : bgMode === 'in-memory'
        ? createInMemoryBackgroundWorkspace(store, {
            entry: getEntry,
            semanticIndex: options?.semanticIndex,
            now: options?.now,
          })
        : undefined;
  const workspace = bg ? bg.workspace : typeof bgMode === 'object' ? bgMode : undefined;
  const mcp = new MemoryMcpServer({
    ownerDid,
    connectorEntry: getEntry,
    store,
    background: workspace,
    semanticIndex: options?.semanticIndex,
    safety: options?.safety,
    siteOrigin: options?.siteOrigin,
    versionSecret: options?.versionSecret,
    production: options?.production,
    maxWritesPerMinute: options?.maxWritesPerMinute,
    searchBudgetMs: options?.searchBudgetMs,
    now: options?.now,
  });

  return {
    ownerDid,
    store,
    entry: currentEntry,
    setEntry(next: ConnectorRegistrationEntry) {
      currentEntry = next;
    },
    issuer,
    grants: issuer?.connectController,
    bg,
    mcp,
    close() {
      bg?.close();
      issuer?.close();
    },
  };
}

export interface McpBackgroundHarness {
  f: BackgroundDwnHarness;
  owner: string;
  dwn: BackgroundDwnStore;
  ledger: BackgroundJobLedger;
  runner: BackgroundJobRunner;
  coordinator: CloudCoordinator;
  issuer: OAuthIssuer;
  workspace: BackgroundWorkspace;
  entry: ConnectorRegistrationEntry;
  mcp: MemoryMcpServer;
  versionSecret: string;
  close: () => Promise<void>;
}

async function createBackgroundDwnCoordinator(options?: {
  prefix?: string;
  startWithoutStock?: boolean;
  withDelegatedRead?: boolean;
  pollMs?: number;
  now?: () => number;
  executeBackgroundDataWrapper?: (
    req: BackgroundDataOperation,
    next: () => Promise<Awaited<ReturnType<BackgroundDwnStore['execute']>>>,
  ) => Promise<Awaited<ReturnType<BackgroundDwnStore['execute']>>>;
}) {
  const prefix = options?.prefix ?? 'mcp-bg';
  const f = await createBackgroundDwnHarness({ startWithoutStock: options?.startWithoutStock });
  const owner = f.owner.did.uri;
  const dwn = new BackgroundDwnStore({
    ownerDid: owner,
    path: join(f.dir, `${prefix}-outbox.sqlite`),
    acquire: f.acquire,
    resolveBundle: async uri => internalWorkspaceBundle(uri) ?? PROTOCOL_CATALOG.find(b => b.definition.module === uri),
  });
  const ledger = new BackgroundJobLedger({
    path: join(f.dir, `${prefix}-jobs.sqlite`),
    secret: `${prefix}-ledger-secret-32-bytes-long-abc`,
    now: options?.now,
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: options?.pollMs ?? 10 });
  const enclavePublicKeyJwk = options?.withDelegatedRead
    ? await crypto.subtle.exportKey(
        'jwk',
        (
          (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
            'deriveBits',
          ])) as CryptoKeyPair
        ).publicKey,
      )
    : undefined;
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    close: () => runner.close(),
    evictMachineDelegatedSession: async () => undefined,
    resolveOwnerEnclaveKey: async () =>
      enclavePublicKeyJwk ? { machineId: 'test-enclave-1', enclavePublicKeyJwk } : undefined,
    ...(options?.withDelegatedRead
      ? {
          storeMachineDelegatedSession: async () => undefined,
          executeDelegatedRead: async ({ request }: { request: MachineDelegatedReadOperation }) => {
            const { enbox } = await f.acquire();
            if (request.operation === 'listMemories') {
              const res = await queryMemoriesWithCoverageFromEnbox(enbox);
              return { memories: res.memories, complete: res.complete };
            }
            if (request.operation === 'listPurgedDigests') {
              const res = await queryPurgedDigestsWithCoverageFromEnbox(enbox);
              return { purgedDigests: [...res.digests], complete: res.complete };
            }
            if (request.operation === 'querySessionsPage') {
              return {
                sessionsPage: await querySessionsPageFromEnbox(enbox, {
                  conversationId: request.conversationId,
                  state: request.state,
                  maxConversations: request.maxConversations,
                }),
              };
            }
            return request.operation === 'readProfile' ? { profile: await queryProfileFromEnbox(enbox) } : {};
          },
        }
      : {}),
    executeBackgroundData: async (
      account: string,
      req: BackgroundDataOperation,
      opts?: { assertActive?: () => void },
    ) => {
      assert.equal(account, owner);
      const exec = () => dwn.execute(req, opts?.assertActive);
      return options?.executeBackgroundDataWrapper ? options.executeBackgroundDataWrapper(req, exec) : exec();
    },
  } as unknown as CloudCoordinator;
  return { f, owner, dwn, ledger, runner, coordinator };
}

/**
 * Stands up a real DWN + BackgroundDwnStore + BackgroundJobLedger + BackgroundWorkspace +
 * OAuthIssuer + MemoryMcpServer bundle shared across MCP integration tests.
 */
export async function createMcpBackgroundHarness(options?: {
  prefix?: string;
  startWithoutStock?: boolean;
  clientId?: string;
  displayName?: string;
  allowedProtocols?: string[];
  grantedScopes?: string[];
  siteOrigin?: string;
  versionSecret?: string;
  pollMs?: number;
  now?: () => number;
  publisher?: BackgroundWorkspaceOptions['publisher'];
  executeBackgroundDataWrapper?: (
    req: BackgroundDataOperation,
    next: () => Promise<Awaited<ReturnType<BackgroundDwnStore['execute']>>>,
  ) => Promise<Awaited<ReturnType<BackgroundDwnStore['execute']>>>;
  store?: MemoryMcpDataStore;
  startWorkspace?: boolean;
}): Promise<McpBackgroundHarness> {
  const prefix = options?.prefix ?? 'mcp-bg';
  const { f, owner, dwn, ledger, runner, coordinator } = await createBackgroundDwnCoordinator({
    prefix,
    startWithoutStock: options?.startWithoutStock,
    pollMs: options?.pollMs,
    now: options?.now,
    executeBackgroundDataWrapper: options?.executeBackgroundDataWrapper,
  });
  const issuer = new OAuthIssuerClass({
    masterKey: `${prefix}-issuer-secret-at-least-32-bytes-long`,
    now: options?.now,
  });
  const grants = issuer.connectController;
  const entry = await grants.upsertConnectorEntry({
    ownerDid: owner,
    clientId: options?.clientId ?? `${prefix}-client`,
    displayName: options?.displayName ?? 'MCP Test Client',
    allowedProtocols: options?.allowedProtocols ?? [],
    allowedMemoryScopes: ['*'],
    grantedScopes: options?.grantedScopes,
  });
  const workspace = new BackgroundWorkspace(coordinator, { connectorAccess: grants, publisher: options?.publisher });
  if (options?.startWorkspace !== false) workspace.start();
  const versionSecret = options?.versionSecret ?? issuer.deriveSecret(`briand-mcp-version-v1:${owner}`);
  const mcp = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => grants.getConnectorById(entry.entryId),
    background: workspace,
    store: options?.store ?? new InMemoryMcpStore(),
    siteOrigin: options?.siteOrigin ?? 'https://briand.example',
    versionSecret,
    now: options?.now,
  });
  return {
    f,
    owner,
    dwn,
    ledger,
    runner,
    coordinator,
    issuer,
    workspace,
    entry,
    mcp,
    versionSecret,
    async close() {
      await runner.close();
      issuer.close();
      ledger.close();
      dwn.close();
      await f.close();
    },
  };
}

/** Signs in a browser owner using their real Workspace Write grant against `/api/auth/{challenge,session}`. */
export async function signInOwnerManagement(
  baseUrl: string,
  f: BackgroundDwnHarness,
  origin = DEFAULT_TEST_ORIGIN,
): Promise<string> {
  const owner = f.owner.did.uri;
  const delegate = (await f.acquire()).enbox;
  const signer = await (await delegate.agent.did.get({ didUri: delegate.delegateDid! }))!.getSigner();
  const management = f.sessionPayload.delegateGrants.find(message => {
    const grant = DwnPermissionGrant.parse(message);
    return (
      grant.scope.interface === 'Records' &&
      'module' in grant.scope &&
      grant.scope.method === 'Write' &&
      grant.scope.module === WORKSPACE_PROTOCOL_URI
    );
  })!;
  const chal = await (
    await fetch(`${baseUrl}/api/auth/challenge`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: '{}',
    })
  ).json();
  const proof = await syntheticAccountProof(chal, delegate.delegateDid!, { ownerDid: owner, grant: management }, data =>
    signer.sign({ data }),
  );
  const res = await fetch(`${baseUrl}/api/auth/session`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(proof),
  });
  assert.equal(res.status, 200);
  const { token } = (await res.json()) as { token: string };
  return token;
}

/** Minimal standalone Enbox wallet identity for browser OAuth `@enbox/connect` relay and popup tests. */
export async function createWalletIdentityHarness(options?: {
  dwnUrl?: string;
  name?: string;
  configureBriand?: boolean;
  configureProfile?: boolean;
  withEnbox?: boolean;
  extraNames?: string[];
}) {
  const dwnUrl = options?.dwnUrl ?? 'https://dwn.example.test';
  const dir = await mkdtemp(join(tmpdir(), 'briand-wallet-id-'));
  const harness = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: join(dir, 'agent'),
  });
  await harness.createAgentDid({ publish: false });
  const rpc = createInProcessDwnRpc(harness);
  harness.agent.rpc = rpc;
  const identity = await harness.createIdentity({
    name: options?.name ?? 'Alice',
    publish: false,
    testDwnUrls: [dwnUrl],
  });
  const extraIdentities = await Promise.all(
    (options?.extraNames ?? []).map(name => harness.createIdentity({ name, publish: false, testDwnUrls: [dwnUrl] })),
  );
  const enbox =
    options?.withEnbox || options?.configureBriand || options?.configureProfile
      ? new Enbox({ agent: harness.agent, connectedDid: identity.did.uri })
      : undefined;
  if (enbox && options?.configureBriand) await enbox.using(BriandProtocol).configure();
  if (enbox && options?.configureProfile) await enbox.using(ProfileModule).configure();
  return {
    dir,
    harness,
    rpc,
    identity,
    extraIdentities,
    enbox,
    ownerDid: identity.did.uri,
    async close() {
      enbox?.close();
      await (harness.agent as EnboxUserAgent).shutdown({ syncStopTimeoutMs: 250 });
      await harness.closeStorage();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Drives the real `@enbox/connect` direct_post relay handshake + wallet approval for a browser OAuth `walletUri`. */
export async function approveWalletConnectRelay(
  walletUri: string,
  harness: PlatformAgentTestHarness,
  providerDidUri: string,
  verifiedRequesterOrigin = 'https://enbox.id',
  rewriteOrigin?: { from: string; to: string },
): Promise<{
  state: string;
  symbols: ReadonlyArray<{ readonly id: number; readonly emoji: string; readonly label: string }>;
}> {
  const rewrite = (url: string) => (rewriteOrigin ? url.replace(rewriteOrigin.from, rewriteOrigin.to) : url);
  const parsedUri = parseWalletConnectUri(walletUri);
  assert.ok(parsedUri, 'Expected parseable wallet connect URI');
  const requestRes = await fetch(rewrite(parsedUri.requestUri));
  assert.equal(requestRes.status, 200);
  const requestJwe = await requestRes.text();
  const openedReq = await ConnectProvider.openRequest({
    jwe: requestJwe,
    decryption: { mode: 'dir', requestKey: parsedUri.encryptionKey },
  });
  assert.equal(openedReq.reply.mode, 'direct_post');
  const handshake = await createConnectVerificationHandshake({ request: openedReq, requestJwe });
  const callbackUrl = rewrite(openedReq.reply.callbackUrl);
  await postRelayHandshake({
    callbackUrl,
    state: openedReq.state,
    walletEpk: handshake.walletEpk,
  });
  const approvalResult = await executeConnectApproval({
    agent: harness.agent,
    providerDid: providerDidUri,
    request: openedReq,
    transport: 'relay',
    verifiedRequesterOrigin,
  });
  const { responseSigner, ...connectApproval } = approvalResult;
  const sealedApproval = await ConnectProvider.sealApprovedResponse({
    request: openedReq,
    providerDid: providerDidUri,
    approval: connectApproval,
    signer: responseSigner,
    handshakeKey: handshake.walletEpk,
  });
  const cbRes = await fetch(callbackUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ state: openedReq.state, id_token: sealedApproval }).toString(),
  });
  assert.equal(cbRes.status, 201);
  return { state: openedReq.state, symbols: handshake.symbols };
}

/**
 * Initiates a `GET /oauth/authorize` browser transaction and returns parsed HTML metadata
 * alongside `postVerify(...)` and `popupHeaders(...)` helpers.
 */
export async function startAuthorizeTx(
  baseUrl: string,
  options: {
    clientId: string;
    redirectUri: string;
    scope?: string;
    resource?: string;
    state?: string;
    codeVerifier?: string;
    headers?: Record<string, string>;
    extraParams?: Record<string, string>;
    expectedStatus?: number;
  },
) {
  const codeVerifier = options.codeVerifier ?? randomBytes(32).toString('base64url');
  const codeChallenge = pkceChallenge(codeVerifier);
  const url = new URL(`${baseUrl}/oauth/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', options.clientId);
  url.searchParams.set('redirect_uri', options.redirectUri);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('resource', options.resource ?? `${baseUrl}/mcp`);
  if (options.scope) url.searchParams.set('scope', options.scope);
  if (options.state) url.searchParams.set('state', options.state);
  for (const [k, v] of Object.entries(options.extraParams ?? {})) url.searchParams.set(k, v);

  const res = await fetch(url, { headers: { Accept: 'text/html', ...(options.headers ?? {}) } });
  assert.equal(res.status, options.expectedStatus ?? 200, `GET /oauth/authorize failed: ${res.status}`);
  const html = await res.text();
  const parsed = parseAuthorizePageHtml(res, html);
  const defaultOrigin = new URL(baseUrl).origin;
  return {
    ...parsed,
    html,
    res,
    codeVerifier,
    codeChallenge,
    popupHeaders(origin = defaultOrigin) {
      return {
        Origin: origin,
        'Content-Type': 'application/json',
        Cookie: parsed.cookie,
        'X-Briand-Consent-Csrf': parsed.consentCsrf,
      };
    },
    postVerify(
      fields: Record<string, string | string[] | undefined> = {},
      opts?: { cookie?: string; origin?: string; headers?: Record<string, string> },
    ) {
      const form = new URLSearchParams();
      if (!('consent_csrf' in fields) && parsed.consentCsrf) form.set('consent_csrf', parsed.consentCsrf);
      for (const [k, v] of Object.entries(fields)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) for (const item of v) form.append(k, item);
        else form.set(k, v);
      }
      const headers: Record<string, string> = {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html',
        Origin: opts?.origin ?? defaultOrigin,
        ...(opts?.cookie === '' ? {} : { Cookie: opts?.cookie ?? parsed.cookie }),
        ...(opts?.headers ?? {}),
      };
      return fetch(`${baseUrl}/oauth/authorize/${parsed.txId}/verify`, {
        method: 'POST',
        headers,
        body: form.toString(),
        redirect: 'manual',
      });
    },
  };
}

/** Completes the same-browser `post_message` popup wallet handshake for an authorize transaction. */
export async function completePopupWalletApproval(
  baseUrl: string,
  tx: Pick<Awaited<ReturnType<typeof startAuthorizeTx>>, 'txId' | 'popupHeaders'>,
  harness: PlatformAgentTestHarness,
  providerDid: string,
  options?: {
    walletOrigin?: string;
    verifiedRequesterOrigin?: string;
    onRequest?: (req: ConnectRequest) => void;
    onApproval?: (approval: Awaited<ReturnType<typeof executeConnectApproval>>) => void;
    skipSubmit?: boolean;
  },
) {
  const walletOrigin = options?.walletOrigin ?? 'https://wallet.enbox.id';
  const priv = await X25519.generateKey();
  const pub = await X25519.computePublicKey({ key: priv });
  const popRes = await fetch(`${baseUrl}/oauth/authorize/${tx.txId}/popup-request`, {
    method: 'POST',
    headers: tx.popupHeaders(),
    body: JSON.stringify({ walletEpk: pub, walletOrigin }),
  });
  assert.equal(popRes.status, 200, `POST popup-request failed: ${popRes.status}`);
  const pop = (await popRes.json()) as { jwe: string; wallet_origin: string };
  const request = await ConnectProvider.openRequest({
    jwe: pop.jwe,
    decryption: { mode: 'ecdh-es', recipientPrivateKey: priv, walletOrigin },
  });
  options?.onRequest?.(request);
  const approval = await executeConnectApproval({
    agent: harness.agent,
    providerDid,
    request,
    transport: 'postMessage',
    verifiedRequesterOrigin: options?.verifiedRequesterOrigin ?? 'https://enbox.id',
  });
  options?.onApproval?.(approval);
  const { responseSigner, ...connectApproval } = approval;
  const sealed = await ConnectProvider.sealApprovedResponse({
    request,
    providerDid,
    approval: connectApproval,
    signer: responseSigner,
  });
  if (!options?.skipSubmit) {
    const respRes = await fetch(`${baseUrl}/oauth/authorize/${tx.txId}/popup-response`, {
      method: 'POST',
      headers: tx.popupHeaders(),
      body: JSON.stringify({ payload: sealed }),
    });
    assert.equal(respRes.status, 200, `POST popup-response failed: ${respRes.status}`);
  }
  return { pop, request, approval, sealed, priv, pub };
}

/** Posts JSON to `/oauth/token` and returns status and parsed JSON body. */
export async function exchangeOAuthToken<T = Record<string, unknown>>(
  baseUrl: string,
  body: Record<string, unknown>,
  headers?: Record<string, string>,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as T };
}

/**
 * Completes a real browser OAuth 2.1 authorization_code ceremony (`GET /oauth/authorize` HTML
 * -> `@enbox/connect` relay approval -> `POST /oauth/authorize/:txId/verify` (with second confirm
 * POST on upgrade using the same `briand_oauth_consent` cookie + `consent_csrf`) -> `POST /oauth/token`).
 */
export async function completeBrowserOAuthFlow(options: {
  baseUrl: string;
  harness: PlatformAgentTestHarness;
  ownerDid: string;
  clientId: string;
  redirectUri: string;
  requestedScope?: string;
  approvedScopes?: string[];
  memoryScopes?: ConnectorMemoryScope[];
  state?: string;
  codeVerifier?: string;
  skipTokenExchange?: boolean;
}): Promise<{
  code: string;
  codeVerifier: string;
  entryId: string;
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}> {
  const resource = `${options.baseUrl}/mcp`;
  const tx = await startAuthorizeTx(options.baseUrl, {
    clientId: options.clientId,
    redirectUri: options.redirectUri,
    scope: options.requestedScope,
    resource,
    state: options.state,
    codeVerifier: options.codeVerifier,
  });
  assert.ok(tx.txId && tx.walletUri && tx.cookie, 'Expected txId, walletUri, and consent cookie in HTML');

  await approveWalletConnectRelay(tx.walletUri, options.harness, options.ownerDid);

  const effectiveMemoryScopes =
    options.memoryScopes !== undefined
      ? options.memoryScopes
      : options.approvedScopes?.some(scope => scope.startsWith('memory:'))
        ? (['fact', 'preference', 'decision', 'constraint'] as ConnectorMemoryScope[])
        : undefined;
  const buildFields = (decision?: 'continue' | 'decline') => ({
    ...(decision ? { decision } : {}),
    ...(options.approvedScopes !== undefined
      ? { consent_submitted: '1', approved_scopes: options.approvedScopes }
      : {}),
    ...(effectiveMemoryScopes !== undefined
      ? { allowed_memory_scopes: effectiveMemoryScopes.length === 0 ? '' : effectiveMemoryScopes }
      : {}),
  });

  let verifyRes = await tx.postVerify(buildFields());
  if (verifyRes.status === 200) verifyRes = await tx.postVerify(buildFields('continue'));
  assert.equal(verifyRes.status, 303, `POST /oauth/authorize/:tx/verify failed: ${await verifyRes.clone().text()}`);
  const code = new URL(verifyRes.headers.get('location') ?? '').searchParams.get('code') ?? '';
  assert.ok(code, 'Expected authorization code in 303 Location header');
  if (options.skipTokenExchange) return { code, codeVerifier: tx.codeVerifier, entryId: '' };

  const tok = await exchangeOAuthToken<{
    access_token: string;
    refresh_token: string;
    expires_in: number;
    scope: string;
  }>(options.baseUrl, {
    grant_type: 'authorization_code',
    code,
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    code_verifier: tx.codeVerifier,
    resource,
  });
  assert.equal(tok.status, 200, `POST /oauth/token failed: ${JSON.stringify(tok.body)}`);
  const payload = JSON.parse(Buffer.from(tok.body.access_token.split('.')[1]!, 'base64url').toString('utf8')) as {
    entry_id: string;
  };
  return { code, codeVerifier: tx.codeVerifier, entryId: payload.entry_id, ...tok.body };
}

/** Registers a DCR client at `POST /oauth/register` and returns its `client_id`. */
export async function registerTestDcrClient(baseUrl: string, clientName: string, redirectUri: string): Promise<string> {
  const res = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri] }),
  });
  assert.equal(res.status, 201);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** Sends a JSON-RPC 2.0 POST request to `/mcp`. */
export async function postMcpRpc<
  T = {
    result?: Record<string, unknown>;
    error?: { code: number; message: string; data?: Record<string, unknown> };
    id?: unknown;
  },
>(
  baseUrl: string,
  accessToken: string,
  method: string,
  params: Record<string, unknown> = {},
  options?: {
    id?: string | number | null;
    headers?: Record<string, string>;
  },
): Promise<{ status: number; headers: Headers; body: T }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    ...(options?.headers ?? {}),
  };
  const payload =
    options?.id === null
      ? { jsonrpc: '2.0', method, ...(Object.keys(params).length ? { params } : {}) }
      : {
          jsonrpc: '2.0',
          id: options?.id ?? 1,
          method,
          ...(Object.keys(params).length ? { params } : {}),
        };
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  const body = (text ? JSON.parse(text) : undefined) as T;
  return { status: res.status, headers: res.headers, body };
}

export interface StartMcpHttpTestServerOptions {
  origin?: string;
  audience?: string | readonly string[];
  production?: boolean;
  dbPath?: string;
  masterKey?: string;
  issuerUrl?: string;
  walletConnectUrl?: string;
  defaultDwnEndpoints?: string[];
  now?: () => number;
  accessTokenTtlSeconds?: number;
  lookupImpl?: OAuthIssuerOptions['lookupImpl'];
  fetchImpl?: OAuthIssuerOptions['fetchImpl'];
  didResolver?: OAuthIssuerOptions['didResolver'];
  dwnRpcClient?: AppOptions['dwnRpcClient'];
  oauthIssuer?: OAuthIssuer;
  coordinator?: CloudCoordinator;
  inference?: AppOptions['inference'];
  managementVerifier?: ConstructorParameters<typeof InferenceAuth>[0]['managementVerifier'];
  withBackgroundDwn?:
    | boolean
    | {
        prefix?: string;
        startWithoutStock?: boolean;
        withDelegatedRead?: boolean;
      };
}

/**
 * Single parameterized MCP + OAuth HTTP test server factory supporting lightweight mode,
 * wallet-backed OAuth mode, full real-DWN background workspace mode, and cold SQLite restarts.
 */
export async function startMcpHttpTestServer(options: StartMcpHttpTestServerOptions = {}) {
  const origin = options.origin ?? DEFAULT_TEST_ORIGIN;
  const masterKey = options.masterKey ?? DEFAULT_TEST_MASTER_KEY;
  const bgOpts = options.withBackgroundDwn === true ? {} : options.withBackgroundDwn || undefined;

  const bgBundle = bgOpts
    ? await createBackgroundDwnCoordinator({
        prefix: bgOpts.prefix ?? 'mcp-http',
        startWithoutStock: bgOpts.startWithoutStock,
        withDelegatedRead: bgOpts.withDelegatedRead,
        now: options.now,
      })
    : undefined;
  const f = bgBundle?.f;
  const dwn = bgBundle?.dwn;
  const ledger = bgBundle?.ledger;
  const runner = bgBundle?.runner;
  const coordinator = bgBundle?.coordinator ?? options.coordinator;

  const effectiveDidResolver = options.didResolver ?? f?.harness.agent.did;
  const effectiveDwnRpcClient = options.dwnRpcClient ?? f?.rpc;
  const effectiveDbPath = options.dbPath ?? (f ? join(f.dir, 'oauth.sqlite') : undefined);
  const ownsIssuer = !options.oauthIssuer;

  const createIssuer = () =>
    options.oauthIssuer ??
    new OAuthIssuerClass({
      dbPath: effectiveDbPath,
      masterKey,
      issuerUrl: options.issuerUrl,
      production: options.production,
      walletConnectUrl: options.walletConnectUrl,
      defaultDwnEndpoints: options.defaultDwnEndpoints,
      now: options.now,
      accessTokenTtlSeconds: options.accessTokenTtlSeconds,
      lookupImpl: options.lookupImpl,
      fetchImpl: options.fetchImpl,
      didResolver: effectiveDidResolver,
    });

  const buildInstance = (issuerInstance: OAuthIssuer) => {
    const auth = new InferenceAuth({
      audience: options.audience ?? origin,
      secure: false,
      managementVerifier: options.managementVerifier ?? (bgOpts ? undefined : async () => true),
    });
    const app = createApp({
      origin,
      production: options.production,
      auth,
      oauthIssuer: issuerInstance,
      coordinator,
      didResolver: effectiveDidResolver,
      dwnRpcClient: effectiveDwnRpcClient,
      defaultDwnEndpoints: options.defaultDwnEndpoints,
      inference: options.inference ?? createMcpFixtureInference(),
    });
    return { auth, app };
  };

  let issuer = createIssuer();
  let { auth, app } = buildInstance(issuer);
  let started = await startHttpServer(app);
  let server: Server = started.server;
  let baseUrl = started.baseUrl;

  const ctx = {
    get app(): Express {
      return app;
    },
    get auth(): InferenceAuth {
      return auth;
    },
    get server(): Server {
      return server;
    },
    get baseUrl(): string {
      return baseUrl;
    },
    get issuer(): OAuthIssuer {
      return issuer;
    },
    get grants() {
      return issuer.connectController;
    },
    get workspace(): BackgroundWorkspace {
      return app.locals.backgroundWorkspace as BackgroundWorkspace;
    },
    f,
    owner: f?.owner.did.uri,
    dwn,
    ledger,
    runner,
    coordinator,
    async restart(opts?: { keepPort?: boolean }) {
      const port = (server.address() as AddressInfo).port;
      server.closeAllConnections();
      await started.close();
      await app.locals.mcpRegistry?.close();
      if (ownsIssuer) issuer.close();
      if (opts?.keepPort) await new Promise(resolve => setTimeout(resolve, 50));
      issuer = createIssuer();
      ({ auth, app } = buildInstance(issuer));
      if (opts?.keepPort) {
        server = app.listen(port, '127.0.0.1');
        await new Promise<void>(resolve => server.once('listening', resolve));
        baseUrl = `http://127.0.0.1:${port}`;
        started = {
          server,
          baseUrl,
          close: async () => {
            app.locals.closeInference?.();
            await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
          },
        };
      } else {
        started = await startHttpServer(app);
        server = started.server;
        baseUrl = started.baseUrl;
      }
      return baseUrl;
    },
    async enrollConnector(input: {
      ownerDid: string;
      clientId: string;
      displayName?: string;
      allowedProtocols?: string[];
      allowedMemoryScopes?: ConnectorMemoryScope[];
      grantedScopes?: string[];
      scope?: string;
      session?: Parameters<OAuthIssuer['connectController']['upsertConnectorEntry']>[0]['session'];
    }) {
      const entry = await issuer.connectController.upsertConnectorEntry({
        ownerDid: input.ownerDid,
        clientId: input.clientId,
        displayName: input.displayName ?? input.clientId,
        allowedProtocols: input.allowedProtocols ?? [BRIAND_PROTOCOL_URI],
        allowedMemoryScopes: input.allowedMemoryScopes ?? ['*'],
        grantedScopes: input.grantedScopes,
        session: input.session,
      });
      const tokens = await issueTestAccessToken(issuer, { entry, resource: `${baseUrl}/mcp`, scope: input.scope });
      return { entry, ...tokens };
    },
    async enrollOAuthClient(input: {
      harness?: PlatformAgentTestHarness;
      ownerDid?: string;
      clientName?: string;
      clientId?: string;
      redirectUri?: string;
      requestedScope?: string;
      approvedScopes?: string[];
      memoryScopes?: ConnectorMemoryScope[];
      state?: string;
      skipTokenExchange?: boolean;
    }) {
      const harness = input.harness ?? f?.harness;
      const ownerDid = input.ownerDid ?? f?.owner.did.uri;
      assert.ok(harness && ownerDid, 'enrollOAuthClient requires harness and ownerDid');
      const redirectUri = input.redirectUri ?? 'http://127.0.0.1:9911/cb';
      const clientId =
        input.clientId ??
        (await registerTestDcrClient(baseUrl, input.clientName ?? `Client ${randomUUID()}`, redirectUri));
      const flow = await completeBrowserOAuthFlow({
        baseUrl,
        harness,
        ownerDid,
        clientId,
        redirectUri,
        requestedScope: input.requestedScope ?? input.approvedScopes?.join(' '),
        approvedScopes: input.approvedScopes,
        memoryScopes: input.memoryScopes,
        state: input.state,
        skipTokenExchange: input.skipTokenExchange,
      });
      return { clientId, redirectUri, ...flow };
    },
    rpc<
      T = {
        result?: Record<string, unknown>;
        error?: { code: number; message: string; data?: Record<string, unknown> };
        id?: unknown;
      },
    >(
      accessToken: string,
      method: string,
      params: Record<string, unknown> = {},
      rpcOpts?: { id?: string | number | null; headers?: Record<string, string> },
    ) {
      return postMcpRpc<T>(baseUrl, accessToken, method, params, rpcOpts);
    },
    callTool<
      T = {
        result?: {
          isError?: boolean;
          content?: Array<{ type: string; text: string }>;
          structuredContent?: Record<string, unknown>;
          _meta?: Record<string, unknown>;
        };
        error?: { code: number; message: string };
        id?: unknown;
      },
    >(
      accessToken: string,
      name: string,
      args: Record<string, unknown> = {},
      rpcOpts?: { id?: string | number | null; headers?: Record<string, string>; meta?: Record<string, unknown> },
    ) {
      return postMcpRpc<T>(
        baseUrl,
        accessToken,
        'tools/call',
        { name, arguments: args, ...(rpcOpts?.meta ? { _meta: rpcOpts.meta } : {}) },
        { id: rpcOpts?.id, headers: rpcOpts?.headers },
      );
    },
    async close() {
      server.closeAllConnections();
      await started.close();
      await app.locals.mcpRegistry?.close();
      if (!bgOpts) await app.locals.coordinator?.close();
      if (runner) await runner.close();
      if (ownsIssuer) issuer.close();
      ledger?.close();
      dwn?.close();
      if (f) await f.close();
    },
  };
  return ctx;
}
