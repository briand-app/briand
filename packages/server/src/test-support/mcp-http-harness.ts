import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import type { BackgroundJob, BackgroundJobKind } from '@briand/shared/background-jobs';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import {
  buildConnectorSpiffeId,
  type ConnectorMemoryScope,
  type ConnectorRegistrationEntry,
  DEFAULT_CONNECTOR_MEMORY_SCOPES,
  ownerDidHash,
} from '@briand/shared/capability-contract';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { syntheticAccountProof } from '@briand/shared/synthetic-account';
import { internalWorkspaceBundle, WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { DwnPermissionGrant, EnboxUserAgent, executeConnectApproval } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import {
  ConnectProvider,
  createConnectVerificationHandshake,
  parseWalletConnectUri,
  postRelayHandshake,
} from '@enbox/connect';
import { BackgroundDwnStore } from '../background-dwn-store.js';
import { BackgroundJobRunner } from '../background-job-runner.js';
import { BackgroundJobLedger } from '../background-jobs.js';
import { BackgroundWorkspace, type BackgroundWorkspaceOptions } from '../background-workspace.js';
import type { CloudCoordinator } from '../cloud-coordinator.js';
import type { MemorySemanticIndex } from '../memory-embeddings.js';
import { MemoryMcpServer } from '../mcp/server/index.js';
import type { MemoryMcpDataStore } from '../mcp/server/types.js';
import { DEFAULT_OAUTH_SCOPES } from '../wallet-oauth/connect-controller.js';
import { mintTokenPair } from '../wallet-oauth/issuer/token-grants.js';
import type { TokenResponse } from '../wallet-oauth/issuer/types.js';
import type { OAuthIssuer } from '../wallet-oauth/oidc-issuer.js';
import { OAuthIssuer as OAuthIssuerClass } from '../wallet-oauth/oidc-issuer.js';
import { createBackgroundDwnHarness, createInProcessDwnRpc } from './background-dwn-harness.js';
import { createStubInference, generateResult } from './background-workspace-harness.js';
import { pkceChallenge } from './http-test-harness.js';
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
    allowedMemoryScopes: [...DEFAULT_CONNECTOR_MEMORY_SCOPES],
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
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    close: () => runner.close(),
    evictMachineDelegatedSession: async () => undefined,
    resolveOwnerEnclaveKey: async () => undefined,
    executeBackgroundData: async (_owner: string, req: BackgroundDataOperation) => {
      if (req.operation === 'read-record') {
        const hit = store.moduleRecords.find(
          r =>
            r.protocol === req.module &&
            r.id === req.recordId &&
            (!req.path || r.path === req.path) &&
            (!req.parentContextId || r.parentContextId === req.parentContextId),
        );
        return hit
          ? {
              record: {
                id: hit.id,
                path: hit.path,
                data: structuredClone(hit.data),
                updatedAt: hit.updatedAt,
                parentContextId: hit.parentContextId,
                dataCid: hit.dataCid,
              },
            }
          : {};
      }
      if (req.operation === 'query') {
        const rows = store.moduleRecords.filter(
          r =>
            r.protocol === req.module &&
            (!req.path || r.path === req.path) &&
            (!req.parentContextId || r.parentContextId === req.parentContextId),
        );
        const offset = typeof req.cursor === 'number' ? req.cursor : 0;
        const limit = Math.max(1, req.limit ?? 50);
        const slice = rows.slice(offset, offset + limit);
        const nextOffset = offset + slice.length;
        return {
          records: slice.map(r => ({
            id: r.id,
            path: r.path,
            data: structuredClone(r.data),
            updatedAt: r.updatedAt,
            parentContextId: r.parentContextId,
            dataCid: r.dataCid,
          })),
          ...(nextOffset < rows.length ? { cursor: nextOffset } : {}),
        };
      }
      return {};
    },
  } as unknown as CloudCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, {
    ...(options?.semanticIndex ? { semanticIndex: options.semanticIndex } : {}),
    ...(options?.now ? { now: options.now } : {}),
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
  const f = await createBackgroundDwnHarness({
    ...(options?.startWithoutStock ? { startWithoutStock: true } : {}),
  });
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
    ...(options?.now ? { now: options.now } : {}),
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 10 });
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    close: () => runner.close(),
    evictMachineDelegatedSession: async () => undefined,
    resolveOwnerEnclaveKey: async () => undefined,
    executeBackgroundData: async (
      _owner: string,
      req: BackgroundDataOperation,
      opts?: { assertActive?: () => void },
    ) => {
      const exec = () => dwn.execute(req, opts?.assertActive);
      return options?.executeBackgroundDataWrapper ? options.executeBackgroundDataWrapper(req, exec) : exec();
    },
  } as unknown as CloudCoordinator;
  const issuer = new OAuthIssuerClass({
    masterKey: `${prefix}-issuer-secret-at-least-32-bytes-long`,
    ...(options?.now ? { now: options.now } : {}),
  });
  const grants = issuer.connectController;
  const entry = await grants.upsertConnectorEntry({
    ownerDid: owner,
    clientId: options?.clientId ?? `${prefix}-client`,
    displayName: options?.displayName ?? 'MCP Test Client',
    allowedProtocols: options?.allowedProtocols ?? [],
    allowedMemoryScopes: ['*'],
    ...(options?.grantedScopes ? { grantedScopes: options.grantedScopes } : {}),
  });
  const workspace = new BackgroundWorkspace(coordinator, {
    connectorAccess: grants,
    ...(options?.publisher ? { publisher: options.publisher } : {}),
  });
  if (options?.startWorkspace !== false) workspace.start();
  const versionSecret = issuer.deriveSecret(`briand-mcp-version-v1:${owner}`);
  const mcp = new MemoryMcpServer({
    ownerDid: owner,
    connectorEntry: () => grants.getConnectorById(entry.entryId),
    background: workspace,
    store: options?.store ?? new InMemoryMcpStore(),
    siteOrigin: options?.siteOrigin ?? 'https://briand.example',
    versionSecret,
    ...(options?.now ? { now: options.now } : {}),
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

/** Minimal standalone Enbox wallet identity for browser OAuth `@enbox/connect` relay tests. */
export async function createWalletIdentityHarness(options?: { dwnUrl?: string; name?: string }) {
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
    testDwnUrls: [options?.dwnUrl ?? 'https://dwn.example.test'],
  });
  return {
    dir,
    harness,
    rpc,
    identity,
    ownerDid: identity.did.uri,
    async close() {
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
): Promise<{
  state: string;
  symbols: ReadonlyArray<{ readonly id: number; readonly emoji: string; readonly label: string }>;
}> {
  const parsedUri = parseWalletConnectUri(walletUri);
  assert.ok(parsedUri, 'Expected parseable wallet connect URI');
  const requestRes = await fetch(parsedUri.requestUri);
  assert.equal(requestRes.status, 200);
  const requestJwe = await requestRes.text();
  const openedReq = await ConnectProvider.openRequest({
    jwe: requestJwe,
    decryption: { mode: 'dir', requestKey: parsedUri.encryptionKey },
  });
  assert.equal(openedReq.reply.mode, 'direct_post');
  const handshake = await createConnectVerificationHandshake({ request: openedReq, requestJwe });
  await postRelayHandshake({
    callbackUrl: openedReq.reply.callbackUrl,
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
  const cbRes = await fetch(openedReq.reply.callbackUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ state: openedReq.state, id_token: sealedApproval }).toString(),
  });
  assert.equal(cbRes.status, 201);
  return { state: openedReq.state, symbols: handshake.symbols };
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
  const codeVerifier = options.codeVerifier ?? `pkce-${Math.random().toString(36).slice(2)}-${'v'.repeat(42)}`;
  const resource = `${options.baseUrl}/mcp`;
  const authzUrl = new URL(`${options.baseUrl}/oauth/authorize`);
  authzUrl.searchParams.set('response_type', 'code');
  authzUrl.searchParams.set('client_id', options.clientId);
  authzUrl.searchParams.set('redirect_uri', options.redirectUri);
  authzUrl.searchParams.set('code_challenge', pkceChallenge(codeVerifier));
  authzUrl.searchParams.set('code_challenge_method', 'S256');
  authzUrl.searchParams.set('resource', resource);
  if (options.requestedScope) authzUrl.searchParams.set('scope', options.requestedScope);
  if (options.state) authzUrl.searchParams.set('state', options.state);

  const authzRes = await fetch(authzUrl);
  assert.equal(authzRes.status, 200, `GET /oauth/authorize failed: ${authzRes.status}`);
  const parsed = parseAuthorizePageHtml(authzRes, await authzRes.text());
  assert.ok(parsed.txId && parsed.walletUri && parsed.cookie, 'Expected txId, walletUri, and consent cookie in HTML');

  await approveWalletConnectRelay(parsed.walletUri, options.harness, options.ownerDid);

  const effectiveMemoryScopes =
    options.memoryScopes !== undefined
      ? options.memoryScopes
      : options.approvedScopes?.some(scope => scope.startsWith('memory:'))
        ? (['fact', 'preference', 'decision', 'constraint'] as ConnectorMemoryScope[])
        : undefined;
  const buildVerifyBody = (decision?: 'continue' | 'decline') => {
    const form = new URLSearchParams();
    if (parsed.consentCsrf) form.set('consent_csrf', parsed.consentCsrf);
    if (decision) form.set('decision', decision);
    if (options.approvedScopes !== undefined) {
      form.set('consent_submitted', '1');
      for (const s of options.approvedScopes) form.append('approved_scopes', s);
    }
    if (effectiveMemoryScopes !== undefined) {
      if (effectiveMemoryScopes.length === 0) form.set('allowed_memory_scopes', '');
      else for (const m of effectiveMemoryScopes) form.append('allowed_memory_scopes', m);
    }
    return form.toString();
  };
  const postVerify = (decision?: 'continue' | 'decline') =>
    fetch(`${options.baseUrl}/oauth/authorize/${parsed.txId}/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: parsed.cookie,
        Origin: new URL(options.baseUrl).origin,
      },
      body: buildVerifyBody(decision),
      redirect: 'manual',
    });

  let verifyRes = await postVerify();
  if (verifyRes.status === 200) {
    verifyRes = await postVerify('continue');
  }
  assert.equal(verifyRes.status, 303, `POST /oauth/authorize/:tx/verify failed: ${await verifyRes.clone().text()}`);
  const loc = new URL(verifyRes.headers.get('location') ?? '');
  const code = loc.searchParams.get('code') ?? '';
  assert.ok(code, 'Expected authorization code in 303 Location header');
  if (options.skipTokenExchange) {
    return { code, codeVerifier, entryId: '' };
  }

  const tokRes = await fetch(`${options.baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      code,
      client_id: options.clientId,
      redirect_uri: options.redirectUri,
      code_verifier: codeVerifier,
      resource,
    }),
  });
  assert.equal(tokRes.status, 200, `POST /oauth/token failed: ${await tokRes.clone().text()}`);
  const tokens = (await tokRes.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    scope: string;
  };
  const payload = JSON.parse(Buffer.from(tokens.access_token.split('.')[1]!, 'base64url').toString('utf8')) as {
    entry_id: string;
  };
  return { code, codeVerifier, entryId: payload.entry_id, ...tokens };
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
