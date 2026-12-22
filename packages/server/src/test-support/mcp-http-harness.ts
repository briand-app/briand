import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import type { BackgroundJob, BackgroundJobKind } from '@briand/shared/background-jobs';
import type { ConnectorMemoryScope, ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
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
import { MemoryMcpServer } from '../mcp/server/index.js';
import type { MemoryMcpDataStore } from '../mcp/server/types.js';
import type { OAuthIssuer } from '../wallet-oauth/oidc-issuer.js';
import { OAuthIssuer as OAuthIssuerClass } from '../wallet-oauth/oidc-issuer.js';
import { createBackgroundDwnHarness, createInProcessDwnRpc } from './background-dwn-harness.js';
import { createStubInference, generateResult } from './background-workspace-harness.js';
import { pkceChallenge } from './http-test-harness.js';
import { InMemoryMcpStore } from './in-memory-mcp-store.js';

type BackgroundDwnHarness = Awaited<ReturnType<typeof createBackgroundDwnHarness>>;

export const DEFAULT_TEST_ORIGIN = 'http://127.0.0.1:5173';
export const DEFAULT_TEST_MASTER_KEY = 'mcp-test-harness-master-key-32-bytes-ok!';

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
 * Completes a real browser OAuth 2.1 authorization_code ceremony (`GET /oauth/authorize?format=json`
 * -> `@enbox/connect` relay approval -> `POST /oauth/authorize/:txId/verify` -> optional `/confirm`
 * on upgrade -> `POST /oauth/token`).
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
  protocols?: string[];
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
  authzUrl.searchParams.set('format', 'json');
  authzUrl.searchParams.set('response_type', 'code');
  authzUrl.searchParams.set('client_id', options.clientId);
  authzUrl.searchParams.set('redirect_uri', options.redirectUri);
  authzUrl.searchParams.set('code_challenge', pkceChallenge(codeVerifier));
  authzUrl.searchParams.set('code_challenge_method', 'S256');
  authzUrl.searchParams.set('resource', resource);
  if (options.requestedScope) authzUrl.searchParams.set('scope', options.requestedScope);
  if (options.state) authzUrl.searchParams.set('state', options.state);
  if (options.protocols?.length) authzUrl.searchParams.set('protocols', options.protocols.join(','));

  const authzRes = await fetch(authzUrl);
  assert.equal(authzRes.status, 200, `GET /oauth/authorize failed: ${authzRes.status}`);
  const authz = (await authzRes.json()) as { transaction_id: string; wallet_uri: string };

  await approveWalletConnectRelay(authz.wallet_uri, options.harness, options.ownerDid);

  const hasExplicitConsent = options.approvedScopes !== undefined || options.memoryScopes !== undefined;
  const effectiveMemoryScopes =
    options.memoryScopes !== undefined
      ? options.memoryScopes
      : options.approvedScopes?.some(scope => scope.startsWith('memory:'))
        ? (['fact', 'preference', 'decision', 'constraint'] as ConnectorMemoryScope[])
        : undefined;
  const consentPayload: Record<string, unknown> = hasExplicitConsent
    ? {
        consent_submitted: true,
        consent_edited: true,
        ...(options.approvedScopes !== undefined
          ? { approved_scopes: options.approvedScopes, scopes_edited: true }
          : {}),
        ...(effectiveMemoryScopes !== undefined
          ? { allowed_memory_scopes: effectiveMemoryScopes, memory_scopes_edited: true }
          : {}),
      }
    : {};
  const verifyRes = await fetch(`${options.baseUrl}/oauth/authorize/${authz.transaction_id}/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(consentPayload),
  });
  assert.equal(verifyRes.status, 200, `POST /oauth/authorize/:tx/verify failed: ${await verifyRes.clone().text()}`);
  let verified = (await verifyRes.json()) as {
    code?: string;
    entry_id?: string;
    requires_consent_confirmation?: boolean;
    confirm_token?: string;
  };
  if (verified.requires_consent_confirmation && verified.confirm_token) {
    const cookie = (verifyRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const confirmRes = await fetch(`${options.baseUrl}/oauth/authorize/${authz.transaction_id}/confirm`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify({
        confirm_token: verified.confirm_token,
        decision: 'continue',
        consent_submitted: true,
        ...(options.approvedScopes !== undefined ? { approved_scopes: options.approvedScopes } : {}),
        ...(options.memoryScopes !== undefined ? { allowed_memory_scopes: options.memoryScopes } : {}),
      }),
    });
    assert.equal(confirmRes.status, 200, `POST /confirm failed: ${await confirmRes.clone().text()}`);
    verified = (await confirmRes.json()) as { code: string; entry_id: string };
  }
  assert.ok(verified.code && verified.entry_id);
  if (options.skipTokenExchange) {
    return { code: verified.code, codeVerifier, entryId: verified.entry_id };
  }

  const tokRes = await fetch(`${options.baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      code: verified.code,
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
  return { code: verified.code, codeVerifier, entryId: verified.entry_id, ...tokens };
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

/** Sends a JSON-RPC 2.0 POST request to `/mcp`, optionally with stateless `2026-07-28` headers & `_meta`. */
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
    stateless?: boolean;
    mcpName?: string;
    headers?: Record<string, string>;
    clientCapabilities?: Record<string, unknown>;
  },
): Promise<{ status: number; headers: Headers; body: T }> {
  const stateless = Boolean(options?.stateless);
  const rpcParams = stateless
    ? {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': options?.clientCapabilities ?? {},
        },
      }
    : params;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    ...(stateless ? { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': method } : {}),
    ...(options?.mcpName ? { 'Mcp-Name': options.mcpName } : {}),
    ...(options?.headers ?? {}),
  };
  const payload =
    options?.id === null
      ? { jsonrpc: '2.0', method, ...(Object.keys(rpcParams).length ? { params: rpcParams } : {}) }
      : {
          jsonrpc: '2.0',
          id: options?.id ?? 1,
          method,
          ...(Object.keys(rpcParams).length ? { params: rpcParams } : {}),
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
