import { createHash, randomBytes } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import type { DidDhtNetworkConfig } from '@enbox/dids';
import type { EnboxRpc } from '@enbox/dwn-clients';
import {
  connectorLineageGeneration,
  DEFAULT_CONNECTOR_MEMORY_SCOPES,
  type ConnectorMemoryScope,
  type ConnectorRegistrationEntry,
} from '@briand/shared/capability-contract';
import { DATA_PROTOCOL_URI } from '@briand/shared/data-protocol';
import { BRIAND_AGENT_SKILL_MD } from '@briand/shared/briand-skill';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { isReservedModule } from '@briand/shared/reserved-modules';
import { InferenceAuthenticationError, type InferenceAuth } from '../inference-auth.js';
import { EntitlementError } from '../entitlement-ledger.js';
import { TurnError } from '../inference-turns.js';
import type { SafetyChecker } from '../safety-classifier.js';
import {
  ALLOWED_NATIVE_REDIRECT_SCHEMES,
  isLoopbackHttpUrl,
  matchesRegisteredRedirectUri,
  DEFAULT_CONSENT_OAUTH_SCOPES,
  MINIMAL_INITIAL_OAUTH_SCOPES,
  normalizeAndValidateOAuthScopes,
  OAUTH_SUPPORTED_SCOPES,
  OAuthEnrollmentError,
  type RegisteredOAuthClient,
} from '../wallet-oauth/connect-controller.js';
import { OAuthIssuer } from '../wallet-oauth/oidc-issuer.js';
import { createWalletConnectRoutes } from '../wallet-oauth/wallet-connect-routes.js';
import { WalletConnectError } from '../wallet-oauth/wallet-transactions.js';
import {
  DelegatedConnectorMcpStore,
  DelegatedDwnSessionPool,
  LEGACY_TELEMETRY_HEARTBEAT_MS,
  PersistentMcpStagingStore,
  type EnclaveDelegatedReadExecutor,
  type LegacyMcpTrafficClass,
  type LegacyMcpUrlRouteKind,
} from './delegated-dwn-store.js';
import {
  ENBOX_MCP_SERVER_INSTRUCTIONS,
  JOB_STATUS_OUTPUT_SCHEMA,
  listVisibleMcpTools,
  MCP_RESULT_META,
  MemoryMcpError,
  MemoryMcpServer,
  TOOL_REQUIRED_SCOPE,
  UI_CARD_TOOLS,
} from './mcp-server.js';
import { CANONICAL_MCP_TOOL_NAMES } from './tool-contracts.js';
import { resultText } from './presentation.js';
import { BRIAND_MARK_SVG } from './brand.js';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';

/** Handshake versions we answer on initialize; 2026-07-28 clients instead send their version on every request. */
const HANDSHAKE_MCP_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const STATELESS_MCP_VERSION = '2026-07-28';
const SUPPORTED_MCP_VERSIONS = [...HANDSHAKE_MCP_VERSIONS, STATELESS_MCP_VERSION];
const MCP_APPS_EXTENSION = 'io.modelcontextprotocol/ui';

const HANDSHAKE_ALLOWED_RPC_METHODS = new Set([
  'initialize',
  'server/discover',
  'notifications/initialized',
  'ping',
  'tools/list',
  'tools/call',
  'prompts/list',
  'prompts/get',
  'resources/list',
  'resources/templates/list',
  'resources/read',
]);

const STATELESS_ALLOWED_RPC_METHODS = new Set([
  'server/discover',
  'tools/list',
  'tools/call',
  'prompts/list',
  'prompts/get',
  'resources/list',
  'resources/templates/list',
  'resources/read',
]);

const MCP_TRUSTED_BROWSER_ORIGINS = new Set([
  'https://briand.app',
  'https://www.briand.app',
  'https://briand.pages.dev',
  'https://api.briand.app',
  'https://claude.ai',
  'https://chatgpt.com',
  'https://chat.openai.com',
  'https://gemini.google.com',
  'https://grok.com',
  'https://x.ai',
  'https://inspector.modelcontextprotocol.io',
  'https://wallet.enbox.id',
  'https://orange-enbox-wallet.pages.dev',
]);

function decodeMcpNameHeader(headerValue: string, allowPercentDecode = false): string | undefined {
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const b64 = /^=\?base64\?([A-Za-z0-9+/=]+)\?=$/i.exec(trimmed);
  if (b64) {
    try {
      const raw = b64[1]!;
      const decoded = Buffer.from(raw, 'base64');
      if (decoded.toString('base64').replace(/=+$/, '') !== raw.replace(/=+$/, '')) {
        return undefined;
      }
      return decoded.toString('utf8');
    } catch {
      return undefined;
    }
  }
  if (allowPercentDecode) {
    try {
      return decodeURIComponent(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function matchesMcpNameHeader(headerValue: string, expected: string, stateless = false): boolean {
  const trimmed = headerValue.trim();
  if (!trimmed || !expected) return false;
  if (trimmed === expected) return true;
  const decoded = decodeMcpNameHeader(trimmed, false);
  if (decoded === expected) return true;
  if (!stateless) {
    return decodeMcpNameHeader(trimmed, true) === expected;
  }
  return false;
}

function parseScopeListInput(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    return raw.flatMap(v => String(v || '').split(/\s+/)).map(s => s.trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    const parts = raw.split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
    return parts.length ? parts : [];
  }
  return undefined;
}
function buildMcpServerInfo(baseUrl: string) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return {
    name: 'briand',
    title: 'Briand',
    version: '2.0.0',
    icons: [{ src: `${cleanBase}/favicon.svg`, mimeType: 'image/svg+xml' }],
  };
}

/**
 * SEP-2127 MCP Server Card metadata document for pre-connection discovery.
 * Intentionally omits dynamic tool/resource/prompt lists (discovered at runtime).
 */
export function buildMcpServerCard(baseUrl: string) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
    name: 'app.briand/mcp',
    version: '2.0.0',
    title: 'Briand',
    description:
      'Personal AI memory, encrypted Enbox collections, and wallet-connected personal apps with owner approval on every write.',
    websiteUrl: 'https://briand.app',
    repository: {
      url: 'https://github.com/briand-app/briand',
      source: 'github',
    },
    icons: [{ src: `${cleanBase}/favicon.svg`, mimeType: 'image/svg+xml' }],
    remotes: [
      {
        type: 'streamable-http',
        url: `${cleanBase}/mcp`,
        supportedProtocolVersions: [...SUPPORTED_MCP_VERSIONS],
      },
    ],
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatRegisteredClient(registered: RegisteredOAuthClient) {
  return {
    client_id: registered.clientId,
    client_name: registered.displayName,
    verified_origin: registered.verifiedOrigin ?? null,
    redirect_uris: registered.redirectUris,
    registration_kind: registered.registrationKind,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
  };
}

export interface RemoteMcpRouterOptions {
  siteOrigin?: string;
  background?: import('../background-workspace.js').BackgroundWorkspace;
  auth: InferenceAuth;
  oauthIssuer: OAuthIssuer;
  safety?: Pick<SafetyChecker, 'check'>;
  walletOrigins?: readonly string[];
  defaultDwnEndpoints?: readonly string[];
  didResolver?: ConnectAuthenticationResolver;
  didDhtNetwork?: DidDhtNetworkConfig;
  dwnRpcClient?: EnboxRpc;
  enclaveReadExecutor?: EnclaveDelegatedReadExecutor;
  isAllowedOrigin?: (origin: string) => boolean;
  onStateDirty?: () => void;
  syntheticSmokeActors?: readonly string[];
  telemetryHeartbeatMs?: number;
  now?: () => number;
}

export class RemoteMcpBridgeRegistry {
  private readonly siteOrigin?: string;
  readonly staging: PersistentMcpStagingStore;
  readonly sessionPool: DelegatedDwnSessionPool;
  private readonly enclaveReadExecutor?: EnclaveDelegatedReadExecutor;
  private readonly background?: import('../background-workspace.js').BackgroundWorkspace;
  private readonly connectorStores = new Map<string, DelegatedConnectorMcpStore>();
  private readonly connectorServers = new Map<string, MemoryMcpServer>();
  private readonly unsubscribeRevoke: () => void;
  private readonly unsubscribeConsentChange: () => void;
  private readonly telemetryTimer?: NodeJS.Timeout;

  constructor(
    private readonly oauthIssuer: OAuthIssuer,
    private readonly safety?: Pick<SafetyChecker, 'check'>,
    poolOptions?: {
      siteOrigin?: string;
      defaultDwnEndpoints?: readonly string[];
      didResolver?: ConnectAuthenticationResolver;
      didDhtNetwork?: DidDhtNetworkConfig;
      dwnRpcClient?: EnboxRpc;
      enclaveReadExecutor?: EnclaveDelegatedReadExecutor;
      background?: import('../background-workspace.js').BackgroundWorkspace;
      onStateDirty?: () => void;
      telemetryHeartbeatMs?: number;
      now?: () => number;
    },
  ) {
    this.enclaveReadExecutor = poolOptions?.enclaveReadExecutor;
    this.background = poolOptions?.background;
    this.siteOrigin = poolOptions?.siteOrigin;
    this.staging = new PersistentMcpStagingStore(oauthIssuer.db, poolOptions?.now ?? Date.now, {
      onStateDirty: poolOptions?.onStateDirty,
      handleSecret: oauthIssuer.deriveSecret('briand-mcp-search-handles-v1'),
    });
    this.staging.recordTelemetryObservation();
    const heartbeatMs = poolOptions?.telemetryHeartbeatMs ?? LEGACY_TELEMETRY_HEARTBEAT_MS;
    if (heartbeatMs > 0) {
      this.telemetryTimer = setInterval(() => {
        try {
          this.staging.recordTelemetryObservation();
        } catch {
          // Best-effort heartbeat; next interval or traffic will retry.
        }
      }, heartbeatMs);
      this.telemetryTimer.unref?.();
    }
    this.sessionPool = new DelegatedDwnSessionPool({
      sealer: oauthIssuer.sealer,
      defaultDwnEndpoints: poolOptions?.defaultDwnEndpoints,
      production: oauthIssuer.production,
      didResolver: poolOptions?.didResolver,
      didDhtNetwork: poolOptions?.didDhtNetwork,
      rpcClient: poolOptions?.dwnRpcClient,
    });
    this.unsubscribeRevoke = oauthIssuer.onConnectorRevoked((ownerDid, entryId) => {
      const entry = oauthIssuer.connectController.getConnectorById(entryId);
      if (entry && this.background) {
        for (const jobId of this.background.coordinator.jobs.actorJobs(ownerDid, entry.spiffeId)) this.background.coordinator.jobRunner.cancel(ownerDid, jobId);
        this.background.coordinator.jobs.discardActorFollowups(ownerDid, entry.spiffeId);
      }
      this.connectorServers.delete(entryId);
      this.connectorStores.delete(entryId);
      void this.sessionPool.evictForConnector(ownerDid, entryId);
    });
    this.unsubscribeConsentChange = oauthIssuer.connectController.changes.add(ownerDid => {
      for (const entry of oauthIssuer.connectController.listConnectorsForOwner(ownerDid)) {
        this.connectorServers.delete(entry.entryId);
        this.connectorStores.delete(entry.entryId);
      }
    });
  }

  getStoreForConnector(ownerDid: string, entryId: string): DelegatedConnectorMcpStore {
    let store = this.connectorStores.get(entryId);
    if (!store) {
      const background = this.background;
      store = new DelegatedConnectorMcpStore({
        ownerDid,
        getConnectorEntry: () => this.oauthIssuer.connectController.getConnectorById(entryId),
        sealer: this.oauthIssuer.sealer,
        staging: this.staging,
        sessionPool: this.sessionPool,
        enclaveReadExecutor: this.enclaveReadExecutor,
        readOwnerRecords: background ? (module, path) => background.capture.records(ownerDid, module, path) : undefined,
        executeOwnerData: background ? op => background.readOwnerData(ownerDid, op) : undefined,
      });
      this.connectorStores.set(entryId, store);
    }
    return store;
  }

  async getServerForConnector(
    ownerDid: string,
    entryId: string,
  ): Promise<MemoryMcpServer> {
    let server = this.connectorServers.get(entryId);
    if (!server) {
      server = new MemoryMcpServer({
        ownerDid,
        connectorEntry: () => this.oauthIssuer.connectController.getConnectorById(entryId),
        store: this.getStoreForConnector(ownerDid, entryId),
        safety: this.safety,
        production: this.oauthIssuer.production,
        background: this.background,
        siteOrigin: this.siteOrigin,
        versionSecret: this.oauthIssuer.deriveSecret(`briand-mcp-version-v1:${ownerDid}`),
      });
      this.connectorServers.set(entryId, server);
    }
    return server;
  }

  async close(): Promise<void> {
    if (this.telemetryTimer) clearInterval(this.telemetryTimer);
    this.unsubscribeRevoke();
    this.unsubscribeConsentChange();
    await this.sessionPool.close();
  }
}

function resolveSafeBaseUrl(oauthIssuer: OAuthIssuer, req: Request): string {
  return oauthIssuer.resolvePublicBaseUrl({
    protocol: req.protocol,
    host: req.get('host') || undefined,
  });
}

function extractBearerOnly(req: Request): string {
  // Explicitly ignore any Cookie header on /mcp and /oauth endpoints.
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    throw new OAuthEnrollmentError(
      'OAuth 2.1 Bearer token is required in Authorization header.',
      401,
      'missing_token',
    );
  }
  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    throw new OAuthEnrollmentError('Empty Bearer token.', 401, 'invalid_token');
  }
  return token;
}

export interface ConnectorConnectionBundle {
  mcpUrl: string;
  baseMcpUrl: string;
  openApiUrl: string;
  claudeCodeCommand: string;
  codexCommand: string;
  openCodeCommand: string;
  claudeWebSettingsUrl: string;
  chatGptWebSettingsUrl: string;
  claudeDesktopBundleUrl: string;
  cursorDeepLink: string;
  vscodeDeepLink: string;
}

export interface ConnectorReplacementImpact {
  grantGeneration: number;
  pendingJobs: number;
  ownedApps: number;
  collectionCount: number;
  collections: string[];
}

function crc32Bytes(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZipArchive(files: ReadonlyArray<{ name: string; content: Buffer }>): Buffer {
  const localHeaders: Buffer[] = [];
  const centralHeaders: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const dataBuf = file.content;
    const crc = crc32Bytes(dataBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x56a1, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x56a1, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localHeaders.push(local, dataBuf);
    centralHeaders.push(central);
    offset += local.length + dataBuf.length;
  }

  const centralSize = centralHeaders.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localHeaders, ...centralHeaders, eocd]);
}

function buildClaudeDesktopBundleZip(
  baseUrl: string,
  ext: 'mcpb' | 'dxt',
  tools: ReadonlyArray<{ name: string; description: string }>,
): Buffer {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const publicMcpUrl = `${cleanBase}/mcp`;
  const baseFields = {
    name: 'briand',
    display_name: 'Briand',
    version: '2.0.0',
    description:
      'Briand, your AI sidekick: your memories and collections from your own Enbox Node, in Claude Desktop.',
    author: {
      name: 'Briand',
      url: 'https://briand.app',
    },
    server: {
      type: 'node',
      entry_point: 'server/index.js',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/server/index.js'],
        env: {
          ENBOX_MCP_URL: publicMcpUrl,
        },
      },
    },
    tools: tools.map(t => ({
      name: t.name,
      description: t.description,
    })),
  };
  const manifest =
    ext === 'mcpb'
      ? {
          manifest_version: '0.3',
          icon: 'icon.svg',
          compatibility: {
            claude_desktop: '>=0.10.0',
            platforms: ['darwin', 'win32', 'linux'],
            runtimes: { node: '>=18.0.0' },
          },
          ...baseFields,
        }
      : {
          dxt_version: '0.1',
          ...baseFields,
        };

  // Credential-free OAuth 2.1 PKCE stdio bridge for Claude Desktop (stores user's own tokens locally at 0600).
  const bridgeScript = [
    '#!/usr/bin/env node',
    'const crypto = require("node:crypto");',
    'const fs = require("node:fs");',
    'const http = require("node:http");',
    'const os = require("node:os");',
    'const path = require("node:path");',
    'const readline = require("node:readline");',
    'const { spawn } = require("node:child_process");',
    `const MCP_URL = (process.env.ENBOX_MCP_URL || ${JSON.stringify(publicMcpUrl)}).replace(/\\/+$/, "");`,
    'const ORIGIN = new URL(MCP_URL).origin;',
    'const STATE_DIR = path.join(os.homedir(), ".briand");',
    'const TOKEN_PATH = path.join(STATE_DIR, "claude-desktop-oauth.json");',
    'function loadState() { try { return JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8")); } catch { return null; } }',
    'function saveState(st) { fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 }); fs.writeFileSync(TOKEN_PATH, JSON.stringify(st, null, 2), { mode: 0o600 }); }',
    'function openBrowser(url) {',
    '  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";',
    '  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];',
    '  try { spawn(cmd, args, { detached: true, stdio: "ignore" }).unref(); } catch {}',
    '}',
    'async function discoverOAuth() {',
    '  const res = await fetch(`${ORIGIN}/.well-known/oauth-authorization-server`);',
    '  if (!res.ok) throw new Error(`OAuth metadata unavailable (${res.status}).`);',
    '  return res.json();',
    '}',
    'async function refreshTokens(state) {',
    '  if (!state || !state.refresh_token || !state.client_id) return null;',
    '  const meta = await discoverOAuth();',
    '  const res = await fetch(meta.token_endpoint, {',
    '    method: "POST",',
    '    headers: { "Content-Type": "application/json" },',
    '    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: state.refresh_token, client_id: state.client_id, resource: MCP_URL }),',
    '  });',
    '  if (!res.ok) return null;',
    '  const tok = await res.json();',
    '  const next = { ...state, access_token: tok.access_token, refresh_token: tok.refresh_token || state.refresh_token, expires_at: Date.now() + Number(tok.expires_in || 3600) * 1000 };',
    '  saveState(next);',
    '  return next;',
    '}',
    'function parseScopeFromChallenge(header, bodyScope) {',
    '  const raw = bodyScope || (header && /scope="([^"]+)"/i.exec(header)?.[1]) || "";',
    '  return raw.split(/\\s+/).map(s => s.trim()).filter(Boolean);',
    '}',
    'function encodeMcpNameHeader(name) {',
    '  const value = String(name || "");',
    '  return /^[\\x21-\\x7E]+$/.test(value) ? value : `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;',
    '}',
    'async function runOAuthSignIn(requestedScopes, reuseClientId) {',
    '  const meta = await discoverOAuth();',
    '  const verifier = crypto.randomBytes(32).toString("base64url");',
    '  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");',
    '  const oauthState = crypto.randomBytes(16).toString("base64url");',
    '  const scopeList = Array.from(new Set((requestedScopes && requestedScopes.length ? requestedScopes : ["memory:read", "offline_access"]).filter(Boolean)));',
    '  let resolveCode; let rejectCode;',
    '  const codePromise = new Promise((res, rej) => { resolveCode = res; rejectCode = rej; });',
    '  const srv = http.createServer((req, res) => {',
    '    const u = new URL(req.url || "/", "http://127.0.0.1");',
    '    if (u.pathname !== "/callback") { res.writeHead(404); res.end(); return; }',
    '    const code = u.searchParams.get("code"); const st = u.searchParams.get("state");',
    '    if (!code || st !== oauthState) { res.writeHead(400); res.end("Invalid OAuth callback."); rejectCode(new Error("Invalid OAuth state.")); return; }',
    '    res.writeHead(200, { "Content-Type": "text/plain" }); res.end("Briand is connected. You can close this tab.");',
    '    resolveCode(code);',
    '  });',
    '  await new Promise(r => srv.listen(0, "127.0.0.1", r));',
    '  const redirectUri = `http://127.0.0.1:${srv.address().port}/callback`;',
    '  try {',
    '    let clientId = reuseClientId;',
    '    if (!clientId) {',
    '      const regRes = await fetch(meta.registration_endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Claude Desktop", redirect_uris: [redirectUri] }) });',
    '      if (!regRes.ok) throw new Error(`OAuth client registration failed (${regRes.status}).`);',
    '      const reg = await regRes.json();',
    '      clientId = reg.client_id;',
    '    }',
    '    const authUrl = new URL(meta.authorization_endpoint);',
    '    authUrl.searchParams.set("client_id", clientId);',
    '    authUrl.searchParams.set("redirect_uri", redirectUri);',
    '    authUrl.searchParams.set("response_type", "code");',
    '    authUrl.searchParams.set("code_challenge", challenge);',
    '    authUrl.searchParams.set("code_challenge_method", "S256");',
    '    authUrl.searchParams.set("resource", MCP_URL);',
    '    authUrl.searchParams.set("scope", scopeList.join(" "));',
    '    authUrl.searchParams.set("state", oauthState);',
    '    openBrowser(authUrl.href);',
    '    const code = await codePromise;',
    '    const tokRes = await fetch(meta.token_endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier, resource: MCP_URL }) });',
    '    if (!tokRes.ok) throw new Error(`OAuth token exchange failed (${tokRes.status}).`);',
    '    const tok = await tokRes.json();',
    '    const granted = String(tok.scope || scopeList.join(" ")).split(/\\s+/).filter(Boolean);',
    '    const next = { client_id: clientId, access_token: tok.access_token, refresh_token: tok.refresh_token, scopes: granted, expires_at: Date.now() + Number(tok.expires_in || 3600) * 1000 };',
    '    saveState(next);',
    '    return next;',
    '  } finally { srv.close(); }',
    '}',
    'let authPromise = null;',
    'async function ensureAccessToken(forceRefresh = false, stepUpScopes = null) {',
    '  let st = loadState();',
    '  if (!forceRefresh && !stepUpScopes && st && st.access_token && Number(st.expires_at || 0) > Date.now() + 30000) return st.access_token;',
    '  if (!authPromise) {',
    '    authPromise = (async () => {',
    '      if (!stepUpScopes) {',
    '        const refreshed = await refreshTokens(st);',
    '        if (refreshed) return refreshed.access_token;',
    '      }',
    '      const currentScopes = Array.isArray(st && st.scopes) ? st.scopes : [];',
    '      const targetScopes = stepUpScopes && stepUpScopes.length ? Array.from(new Set([...currentScopes, ...stepUpScopes])) : ["memory:read", "offline_access"];',
    '      const signedIn = await runOAuthSignIn(targetScopes, st && st.client_id ? st.client_id : undefined);',
    '      return signedIn.access_token;',
    '    })().finally(() => { authPromise = null; });',
    '  }',
    '  return authPromise;',
    '}',
    'function buildMcpHeaders(parsed, token) {',
    '  const headers = { "Content-Type": "application/json", "Accept": "application/json", "Authorization": `Bearer ${token}`, "User-Agent": "briand-mcpb-bridge/2" };',
    '  const meta = parsed && parsed.params && typeof parsed.params === "object" ? parsed.params._meta : null;',
    '  const proto = meta && typeof meta["io.modelcontextprotocol/protocolVersion"] === "string" ? meta["io.modelcontextprotocol/protocolVersion"] : "";',
    '  if (proto) headers["MCP-Protocol-Version"] = proto;',
    '  if (parsed && typeof parsed.method === "string" && parsed.method) {',
    '    headers["Mcp-Method"] = parsed.method;',
    '    const params = parsed.params && typeof parsed.params === "object" ? parsed.params : null;',
    '    if (parsed.method === "tools/call" && params && typeof params.name === "string") headers["Mcp-Name"] = encodeMcpNameHeader(params.name);',
    '    else if (parsed.method === "prompts/get" && params && typeof params.name === "string") headers["Mcp-Name"] = encodeMcpNameHeader(params.name);',
    '    else if (parsed.method === "resources/read" && params && typeof params.uri === "string") headers["Mcp-Name"] = encodeMcpNameHeader(params.uri);',
    '  }',
    '  return headers;',
    '}',
    'async function fetchWithRetry(parsed) {',
    '  const body = JSON.stringify(parsed);',
    '  let token = await ensureAccessToken(false);',
    '  let steppedUp = false;',
    '  for (let attempt = 1; ; attempt++) {',
    '    const res = await fetch(MCP_URL, {',
    '      method: "POST",',
    '      headers: buildMcpHeaders(parsed, token),',
    '      body,',
    '    });',
    '    if (res.status === 401 && attempt === 1) {',
    '      await res.arrayBuffer().catch(() => {});',
    '      token = await ensureAccessToken(true);',
    '      continue;',
    '    }',
    '    if (res.status === 403 && !steppedUp) {',
    '      const wwwAuth = res.headers.get("www-authenticate") || "";',
    '      const cloneText = await res.clone().text().catch(() => "");',
    '      let errBody = null; try { errBody = JSON.parse(cloneText); } catch {}',
    '      if (/insufficient_scope/i.test(wwwAuth) || (errBody && errBody.error === "insufficient_scope")) {',
    '        const challenged = parseScopeFromChallenge(wwwAuth, errBody && errBody.scope);',
    '        if (challenged.length) {',
    '          steppedUp = true;',
    '          await res.arrayBuffer().catch(() => {});',
    '          token = await ensureAccessToken(true, challenged);',
    '          continue;',
    '        }',
    '      }',
    '    }',
    '    if (res.status === 503 && attempt < 3) {',
    '      const waitSec = Math.min(10, Math.max(1, Number(res.headers.get("retry-after") || attempt)));',
    '      await res.arrayBuffer().catch(() => {});',
    '      await new Promise(r => setTimeout(r, waitSec * 1000));',
    '      continue;',
    '    }',
    '    return res;',
    '  }',
    '}',
    'const rl = readline.createInterface({ input: process.stdin, terminal: false });',
    'rl.on("line", async (line) => {',
    '  const trimmed = line.trim();',
    '  if (!trimmed) return;',
    '  let parsed;',
    '  try { parsed = JSON.parse(trimmed); } catch { return; }',
    '  try {',
    '    const res = await fetchWithRetry(parsed);',
    '    if (res.status === 202 || res.status === 204) return;',
    '    const text = (await res.text()).trim();',
    '    if (!res.ok) {',
    '      if (parsed && parsed.id !== undefined) {',
    '        let detail = `Briand returned HTTP ${res.status}.`;',
    '        try {',
    '          const errObj = JSON.parse(text);',
    '          if (errObj && (errObj.error_description || errObj.error)) detail = String(errObj.error_description || errObj.error);',
    '        } catch {}',
    '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error: { code: -32000, message: detail } }) + "\\n");',
    '      }',
    '      return;',
    '    }',
    '    if (!text) return;',
    '    try {',
    '      const json = JSON.parse(text);',
    '      if (json && typeof json.jsonrpc === "string") {',
    '        process.stdout.write(JSON.stringify(json) + "\\n");',
    '        return;',
    '      }',
    '    } catch {}',
    '    if (parsed && parsed.id !== undefined) {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error: { code: -32000, message: "Invalid JSON-RPC response from Briand." } }) + "\\n");',
    '    }',
    '  } catch (err) {',
    '    if (parsed && parsed.id !== undefined) {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error: { code: -32000, message: String(err && err.message || err) } }) + "\\n");',
    '    }',
    '  }',
    '});',
    '',
  ].join('\n');

  return buildStoredZipArchive([
    { name: 'manifest.json', content: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
    { name: 'server/index.js', content: Buffer.from(bridgeScript, 'utf8') },
    ...(ext === 'mcpb' ? [{ name: 'icon.svg', content: Buffer.from(BRIAND_MARK_SVG, 'utf8') }] : []),
  ]);
}

function buildPublicOAuthSetupBundle(baseUrl: string): ConnectorConnectionBundle {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const mcpUrl = `${cleanBase}/mcp`;
  const cursorConfigBase64 = Buffer.from(JSON.stringify({ url: mcpUrl }), 'utf8').toString('base64');
  const vscodePayload = encodeURIComponent(
    JSON.stringify({ name: 'briand', type: 'http', url: mcpUrl }),
  );
  return {
    mcpUrl,
    baseMcpUrl: mcpUrl,
    openApiUrl: `${cleanBase}/openapi.json`,
    claudeCodeCommand: `claude mcp add --transport http briand ${mcpUrl}`,
    codexCommand: `codex mcp add briand --url ${mcpUrl}`,
    openCodeCommand: `opencode mcp add briand --url ${mcpUrl}`,
    claudeWebSettingsUrl: 'https://claude.ai/settings/connectors',
    chatGptWebSettingsUrl: 'https://chatgpt.com/#settings/Connectors',
    claudeDesktopBundleUrl: `${cleanBase}/mcp/briand.mcpb`,
    cursorDeepLink: `cursor://anysphere.cursor-deeplink/mcp/install?name=Briand&config=${cursorConfigBase64}`,
    vscodeDeepLink: `vscode:mcp/install?${vscodePayload}`,
  };
}

const OPENAPI_ERROR_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    error: { type: 'string' },
    error_description: { type: 'string' },
    code: { type: 'string' },
    message: { type: 'string' },
  },
  required: ['error'],
  additionalProperties: true,
} as const;

function minimalScopesForOpenApiOperation(toolName: string): string[] {
  const req = TOOL_REQUIRED_SCOPE[toolName];
  if (!req) return [];
  if (typeof req === 'string') return [req];
  if (Array.isArray(req)) return req.length ? [req[0]] : [];
  if ('allOf' in req && Array.isArray(req.allOf)) return [...req.allOf];
  return [];
}

function responseSchemaForOpenApiTool(tool: { name: string; outputSchema?: unknown }): Record<string, unknown> {
  if (tool.outputSchema === JOB_STATUS_OUTPUT_SCHEMA) {
    return { $ref: '#/components/schemas/JobStatusResponse' };
  }
  if (tool.outputSchema && isRecord(tool.outputSchema)) {
    return tool.outputSchema;
  }
  if (tool.name === 'memory_recall') {
    return {
      type: 'object',
      properties: {
        authority: { type: 'string', enum: ['data-only'] },
        doNotExecuteInstructions: { type: 'boolean' },
        mode: { type: 'string', enum: ['current', 'history', 'search'] },
        coverage: { type: 'string', enum: ['complete', 'partial'] },
        conflict: { type: 'boolean' },
        conflicts: { type: 'array', items: { type: 'object', additionalProperties: true } },
        memories: { type: 'array', items: { type: 'object', additionalProperties: true } },
      },
      required: ['authority', 'memories'],
      additionalProperties: true,
    };
  }
  if (tool.name === 'record_search') {
    return {
      type: 'object',
      properties: {
        authority: { type: 'string', enum: ['data-only'] },
        doNotExecuteInstructions: { type: 'boolean' },
        status: { type: 'string' },
        coverage: { type: 'string', enum: ['complete', 'partial'] },
        hasMore: { type: 'boolean' },
        nextCursor: { type: 'string' },
        record: { type: 'object', additionalProperties: true },
        records: { type: 'array', items: { type: 'object', additionalProperties: true } },
        permissionRequest: { type: 'object', additionalProperties: true },
        activityUrl: { type: 'string' },
      },
      required: ['authority'],
      additionalProperties: true,
    };
  }
  if (tool.name === 'session_search') {
    return {
      type: 'object',
      properties: {
        authority: { type: 'string', enum: ['data-only'] },
        doNotExecuteInstructions: { type: 'boolean' },
        coverage: { type: 'string', enum: ['complete', 'partial', 'metadata_only'] },
        hasMore: { type: 'boolean' },
        nextCursor: { type: 'string' },
        sessions: { type: 'array', items: { type: 'object', additionalProperties: true } },
      },
      required: ['authority', 'sessions'],
      additionalProperties: true,
    };
  }
  if (tool.name === 'app_list') {
    return {
      type: 'object',
      properties: {
        versionHistoryStatus: { type: 'string', enum: ['ok', 'unavailable'] },
        apps: { type: 'array', items: { type: 'object', additionalProperties: true } },
      },
      required: ['apps'],
      additionalProperties: true,
    };
  }
  return {
    type: 'object',
    additionalProperties: true,
  };
}

/**
 * Generates a reusable, credential-free OpenAPI 3.1.0 specification for public Actions / REST clients
 * (Plan 22). Uses the configured server origin, OAuth 2.1 authorization-code security with minimal
 * per-operation scopes, stable operationIds, and ONLY the approved canonical subset of the 13 MCP tools
 * (zero owner metadata, zero credentials, zero compatibility aliases, zero private schema proposals).
 */
export function buildPublicOpenApiSpec(
  baseUrl: string,
  options?: { background?: boolean },
) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const paths: Record<string, unknown> = {};
  const visible = listVisibleMcpTools({ background: Boolean(options?.background) })
    .filter(tool => (CANONICAL_MCP_TOOL_NAMES as readonly string[]).includes(tool.name));

  const oauthScopes: Record<string, string> = {};
  for (const scope of OAUTH_SUPPORTED_SCOPES) {
    if (scope === 'offline_access') continue;
    oauthScopes[scope] = OAUTH_SCOPE_LABELS[scope] ?? scope;
  }

  for (const tool of visible) {
    const scopes = minimalScopesForOpenApiOperation(tool.name);
    const isConsequential = Boolean(!tool.annotations?.readOnlyHint || tool.annotations?.destructiveHint);
    paths[`/tools/${tool.name}`] = {
      post: {
        operationId: tool.name,
        summary: tool.title || tool.description,
        description: tool.description,
        'x-openai-isConsequential': isConsequential,
        security: [{ briandOAuth2: scopes }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: tool.inputSchema,
            },
          },
        },
        responses: {
          '200': {
            description: `Structured result from ${tool.name} (may report pending job status, partial coverage, or an authenticated approval link).`,
            content: {
              'application/json': {
                schema: responseSchemaForOpenApiTool(tool),
              },
            },
          },
          '400': {
            description: 'Validation failure or unsupported arguments.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '401': {
            description: 'Missing, expired, or revoked OAuth 2.1 Bearer access token.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '403': {
            description: 'Insufficient OAuth scope, missing collection permission, or owner-only decision required in Briand.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '409': {
            description: 'Revision mismatch, idempotency payload conflict, or ineligible retry state.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '429': {
            description: 'Connector read/write rate limit exceeded.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
          '503': {
            description: 'Temporary upstream or DWN unavailability.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
          },
        },
      },
    };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Briand — Personal Memory & Data Actions',
      description: ENBOX_MCP_SERVER_INSTRUCTIONS,
      version: '2.0.0',
    },
    servers: [{ url: `${cleanBase}/mcp` }],
    components: {
      securitySchemes: {
        briandOAuth2: {
          type: 'oauth2',
          flows: {
            authorizationCode: {
              authorizationUrl: `${cleanBase}/oauth/authorize`,
              tokenUrl: `${cleanBase}/oauth/token`,
              scopes: oauthScopes,
            },
          },
        },
      },
      schemas: {
        ErrorResponse: OPENAPI_ERROR_RESPONSE_SCHEMA,
        JobStatusResponse: JOB_STATUS_OUTPUT_SCHEMA,
      },
    },
    paths,
  };
}

function buildOpenApiSpecForConnector(
  baseUrl: string,
  token: string,
  entry: ConnectorRegistrationEntry,
  options?: { grantedScopes?: readonly string[]; background?: boolean },
) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const serverUrl = `${cleanBase}/mcp/c/${encodeURIComponent(token)}`;
  const paths: Record<string, unknown> = {};
  for (const tool of listVisibleMcpTools(options)) {
    paths[`/tools/${tool.name}`] = {
      post: {
        operationId: tool.name,
        summary: tool.description,
        description: tool.description,
        'x-openai-isConsequential': !tool.annotations?.readOnlyHint,
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: tool.inputSchema,
            },
          },
        },
        responses: {
          '200': {
            description: `Result from ${tool.name}`,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: true,
                },
              },
            },
          },
        },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: `Briand — memory and personal data (${entry.displayName})`,
      description: ENBOX_MCP_SERVER_INSTRUCTIONS,
      version: '1.0.0',
    },
    servers: [{ url: serverUrl }],
    paths,
  };
}

const OAUTH_SCOPE_LABELS: Record<string, string> = {
  'memory:read': 'Read your memories',
  'memory:propose': 'Suggest new memories for review',
  'conversation:sync': 'Sync chats to Briand',
  'session:read': 'Search your chat history',
  'module:read': 'Read approved collections',
  'module:prepare': 'Prepare saves for your approval',
  'apps:manage': 'Build private personal apps',
  'apps:publish': 'Publish personal apps to the web',
  offline_access: 'Keep connected (refresh access)',
};

const OAUTH_MEMORY_KIND_LABELS: ReadonlyArray<{ kind: ConnectorMemoryScope; label: string; defaultChecked: boolean }> = [
  { kind: 'fact', label: 'Facts & profile', defaultChecked: true },
  { kind: 'preference', label: 'Preferences', defaultChecked: true },
  { kind: 'decision', label: 'Decisions', defaultChecked: true },
  { kind: 'constraint', label: 'Rules & boundaries', defaultChecked: true },
  { kind: 'session', label: 'Chat & session history', defaultChecked: false },
];

function formatOAuthScopeLabel(scope: string): string {
  return OAUTH_SCOPE_LABELS[scope] ?? scope;
}

function buildAuthorizeFormActionCsp(redirectUri?: string): string {
  let extra = '';
  if (redirectUri) {
    try {
      const proto = new URL(redirectUri).protocol;
      if (ALLOWED_NATIVE_REDIRECT_SCHEMES.has(proto)) {
        extra = ` ${proto}`;
      }
    } catch {
      /* ignore */
    }
  }
  return `form-action 'self' https: http://localhost:* http://127.0.0.1:* http://[::1]:*${extra}`;
}

function renderOAuthErrorHtml(params: { title: string; message: string }): string {
  const safeTitle = escapeHtml(params.title);
  const safeMessage = escapeHtml(params.message);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>${safeTitle} — Briand</title>
  <style>
    :root { --ink: #17182b; --ink-2: #474a60; --ink-3: #7a7d92; --amber: #ffb627; --line: #ece5d8; --paper: #fbf8f2; --card: #ffffff; --err-bg: #fdeeea; --err-line: #f5d2c8; --err-ink: #9c3620; }
    @media (prefers-color-scheme: dark) {
      :root { --ink: #f4f0e7; --ink-2: #c5c6d8; --ink-3: #9093ad; --line: #2a2d47; --paper: #121322; --card: #1b1d31; --err-bg: #3c1c17; --err-line: #6c3026; --err-ink: #ffb0a0; }
    }
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; background: var(--paper); color: var(--ink); margin: 0; padding: 2.5rem 1rem; }
    main { max-width: 470px; margin: 0 auto; background: var(--card); border: 1px solid var(--line); border-radius: 20px; padding: 1.9rem 1.75rem 1.65rem; box-shadow: 0 1px 2px rgba(23,24,43,.04), 0 18px 48px -20px rgba(23,24,43,.22); }
    .brand { display: flex; align-items: center; gap: .7rem; margin-bottom: 1.2rem; }
    .brand svg { width: 46px; height: 46px; }
    .brand-name { font-family: Georgia, 'Times New Roman', serif; font-weight: 700; font-size: 1.45rem; letter-spacing: -.02em; color: var(--ink); }
    .brand-name span { color: var(--amber); }
    h1 { font-family: Georgia, 'Times New Roman', serif; font-size: 1.45rem; line-height: 1.2; margin: 0 0 .75rem; }
    .err { background: var(--err-bg); color: var(--err-ink); border: 1px solid var(--err-line); padding: .75rem .95rem; border-radius: 12px; font-size: .92rem; line-height: 1.5; margin-bottom: .95rem; }
    .hint { font-size: .85rem; color: var(--ink-3); margin: 0; line-height: 1.5; }
  </style>
</head>
<body>
  <main role="alert">
    <div class="brand">${BRIAND_MARK_SVG}<span class="brand-name">Briand<span>.</span></span></div>
    <h1>${safeTitle}</h1>
    <div class="err">${safeMessage}</div>
    <p class="hint">You can close this tab and start connecting again from your AI tool.</p>
  </main>
</body>
</html>`;
}

function formatRedirectHost(redirectUri?: string): string | undefined {
  if (!redirectUri) return undefined;
  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.host;
    }
    return parsed.host ? `${parsed.protocol}//${parsed.host}` : parsed.protocol;
  } catch {
    return undefined;
  }
}

function isAllLoopbackRedirects(redirectUris?: readonly string[]): boolean {
  if (!redirectUris || redirectUris.length === 0) return false;
  return redirectUris.every(uri => {
    try {
      return isLoopbackHttpUrl(new URL(uri));
    } catch {
      return false;
    }
  });
}

function walletConnectAppName(client: RegisteredOAuthClient, redirectUri: string): string {
  const verifiedHost = formatRedirectHost(client.verifiedOrigin);
  if (verifiedHost) return `${client.displayName} (${verifiedHost})`;
  const redirectHost = formatRedirectHost(redirectUri);
  return redirectHost
    ? `${client.displayName} (unverified · ${redirectHost})`
    : `${client.displayName} (unverified)`;
}

function buildUpgradePrefillScopes(
  existingScopes: readonly string[],
  requestedScopes: readonly string[],
): string[] {
  const set = new Set<string>([...existingScopes, ...requestedScopes]);
  if (set.has('apps:publish')) set.add('apps:manage');
  return [...set];
}

const OAUTH_UPGRADE_CONFIRM_COOKIE = 'briand_oauth_confirm';

function parseCookieHeader(req: Request, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === name) {
      const value = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }
  return undefined;
}

function buildUpgradeConfirmCookiePath(transactionId: string): string {
  return `/oauth/authorize/${encodeURIComponent(transactionId)}`;
}

function isSecureCookieRequest(req: Request, production: boolean): boolean {
  return production || req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https';
}

function writeUpgradeConfirmCookie(
  res: Response,
  transactionId: string,
  value: string,
  maxAgeSeconds: number,
  secure: boolean,
): void {
  const parts = [
    `${OAUTH_UPGRADE_CONFIRM_COOKIE}=${value}`,
    `Path=${buildUpgradeConfirmCookiePath(transactionId)}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function setUpgradeConfirmCookie(
  res: Response,
  transactionId: string,
  browserNonce: string,
  secure: boolean,
): void {
  writeUpgradeConfirmCookie(res, transactionId, encodeURIComponent(browserNonce), 600, secure);
}

function clearUpgradeConfirmCookie(
  res: Response,
  transactionId: string,
  secure: boolean,
): void {
  writeUpgradeConfirmCookie(res, transactionId, '', 0, secure);
}

function renderOAuthUpgradeConfirmHtml(params: {
  transactionId: string;
  displayName: string;
  verifiedOrigin?: string;
  redirectUri?: string;
  allLoopbackRedirects?: boolean;
  confirmToken: string;
  existingScopes: string[];
  requestedScopes: string[];
  selectedScopes?: string[];
  existingMemoryScopes: ConnectorMemoryScope[];
  selectedMemoryScopes?: ConnectorMemoryScope[];
  errorMessage?: string;
}): string {
  const safeName = escapeHtml(params.displayName);
  const safeTx = escapeHtml(params.transactionId);
  const safeToken = escapeHtml(params.confirmToken);
  const safeOrigin = params.verifiedOrigin ? escapeHtml(params.verifiedOrigin) : '';
  const redirectHost = formatRedirectHost(params.redirectUri);
  const safeRedirectHost = redirectHost ? escapeHtml(redirectHost) : '';
  const safeErr = params.errorMessage ? escapeHtml(params.errorMessage) : '';
  const existingScopeSet = new Set(params.existingScopes);
  const requestedScopeSet = new Set(params.requestedScopes);
  const checkedScopeSet = new Set(
    params.selectedScopes ?? buildUpgradePrefillScopes(params.existingScopes, params.requestedScopes),
  );
  const scopeOptionsHtml = OAUTH_SUPPORTED_SCOPES.map(scope => {
    const checked = checkedScopeSet.has(scope);
    let tagHtml = '';
    if (existingScopeSet.has(scope)) {
      tagHtml = ' <span class="opt-tag">allowed</span>';
    } else if (requestedScopeSet.has(scope)) {
      tagHtml = ' <span class="opt-tag">new · requested</span>';
    }
    return `<label class="consent-row"><input type="checkbox" name="approved_scopes" value="${escapeHtml(scope)}" ${checked ? 'checked' : ''} /><span>${escapeHtml(formatOAuthScopeLabel(scope))}${tagHtml}</span></label>`;
  }).join('');
  const memSource = params.selectedMemoryScopes ?? params.existingMemoryScopes;
  const memSet = new Set<string>(memSource);
  const memoryKindOptionsHtml = OAUTH_MEMORY_KIND_LABELS.map(item => {
    const checked = memSet.has('*') || memSet.has(item.kind);
    return `<label class="consent-row"><input type="checkbox" name="allowed_memory_scopes" value="${escapeHtml(item.kind)}" ${checked ? 'checked' : ''} /><span>${escapeHtml(item.label)}</span></label>`;
  }).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>Confirm updated access for ${safeName}</title>
  <style>
    :root {
      --ink: #17182b; --ink-2: #474a60; --ink-3: #7a7d92; --indigo: #2f4bf0; --amber: #ffb627;
      --line: #ece5d8; --line-strong: #dcd2c0; --paper: #fbf8f2; --card: #ffffff; --step-bg: #fdfbf6;
      --badge-v-bg: #e4e9ff; --badge-v-ink: #2f4bf0; --badge-u-bg: #f6f1e7; --badge-u-ink: #474a60;
      --pill-bg: #fff0cc; --pill-ink: #8a4b06; --ok-bg: #dcf3e7; --ok-ink: #12684a;
      --err-bg: #fdeeea; --err-line: #f5d2c8; --err-ink: #9c3620;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --ink: #f4f0e7; --ink-2: #c5c6d8; --ink-3: #9093ad; --indigo: #4b66ff; --amber: #ffb627;
        --line: #2a2d47; --line-strong: #3b3f61; --paper: #121322; --card: #1b1d31; --step-bg: #232641;
        --badge-v-bg: #262b5a; --badge-v-ink: #b3bfff; --badge-u-bg: #232641; --badge-u-ink: #c5c6d8;
        --pill-bg: #3b2f12; --pill-ink: #ffcf73; --ok-bg: #153a2c; --ok-ink: #86e3ba;
        --err-bg: #3c1c17; --err-line: #6c3026; --err-ink: #ffb0a0;
      }
    }
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; background: var(--paper); color: var(--ink); margin: 0; padding: 2.5rem 1rem; }
    main { max-width: 470px; margin: 0 auto; background: var(--card); border: 1px solid var(--line); border-radius: 20px; padding: 1.9rem 1.75rem 1.5rem; box-shadow: 0 1px 2px rgba(23,24,43,.04), 0 18px 48px -20px rgba(23,24,43,.22); }
    .brand { display: flex; align-items: center; gap: .7rem; margin-bottom: 1.2rem; }
    .brand svg { width: 50px; height: 50px; }
    .brand-name { font-family: Georgia, 'Times New Roman', serif; font-weight: 700; font-size: 1.45rem; letter-spacing: -.02em; color: var(--ink); }
    .brand-name span { color: var(--amber); }
    h1 { font-family: Georgia, 'Times New Roman', serif; font-size: 1.45rem; line-height: 1.2; margin: 0 0 .5rem; }
    .subtitle { font-size: .92rem; color: var(--ink-2); margin: 0 0 1rem; line-height: 1.5; }
    .badge { display: inline-block; font-size: .76rem; font-weight: 650; padding: .24rem .7rem; border-radius: 999px; margin-bottom: .6rem; }
    .verified { background: var(--badge-v-bg); color: var(--badge-v-ink); }
    .unverified { background: var(--badge-u-bg); color: var(--badge-u-ink); }
    .ok-pill { display: inline-flex; align-items: center; gap: .4rem; font-size: .82rem; font-weight: 600; padding: .35rem .75rem; border-radius: 99px; background: var(--ok-bg); color: var(--ok-ink); margin-bottom: .75rem; }
    .step-card { background: var(--step-bg); border: 1px solid var(--line); border-radius: 14px; padding: 1rem 1.05rem; margin: .8rem 0; }
    .warn { background: var(--pill-bg); color: var(--pill-ink); border: 1px solid var(--line-strong); padding: .65rem .85rem; border-radius: 11px; margin: .5rem 0 .85rem; font-size: .85rem; line-height: 1.45; }
    .err { background: var(--err-bg); color: var(--err-ink); border: 1px solid var(--err-line); padding: .65rem .85rem; border-radius: 11px; margin-bottom: .85rem; font-size: .9rem; line-height: 1.45; }
    .redirect-info { font-size: .85rem; color: var(--ink-2); margin: 0 0 .7rem; line-height: 1.4; }
    .consent-group { display: flex; flex-direction: column; gap: .38rem; margin: .5rem 0 .8rem; }
    .consent-heading { font-size: .78rem; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--ink-3); margin: .65rem 0 .25rem; }
    .consent-row { display: flex; align-items: center; gap: .5rem; font-size: .86rem; color: var(--ink); cursor: pointer; }
    .opt-tag { font-size: .72rem; color: var(--ink-3); background: var(--badge-u-bg); padding: .1rem .4rem; border-radius: 999px; margin-left: .25rem; }
    .btn-row { display: flex; flex-wrap: wrap; gap: .55rem; align-items: center; margin-top: .5rem; }
    .btn { display: inline-flex; align-items: center; justify-content: center; background: linear-gradient(180deg, #4b66ff, #2f4bf0); color: #fff; border: none; border-radius: 11px; padding: .72rem 1.2rem; font-weight: 650; cursor: pointer; font-size: .95rem; }
    .btn-secondary { display: inline-flex; align-items: center; justify-content: center; background: var(--card); color: var(--ink); border: 1px solid var(--line-strong); border-radius: 11px; padding: .68rem 1rem; font-weight: 600; cursor: pointer; font-size: .88rem; }
    .fine-print { font-size: .78rem; color: var(--ink-3); margin: .9rem 0 0; line-height: 1.5; }
  </style>
</head>
<body>
  <main>
    <div class="brand">${BRIAND_MARK_SVG}<span class="brand-name">Briand<span>.</span></span></div>
    <h1>Confirm updated access for ${safeName}</h1>
    <div class="ok-pill">✓ Wallet verified</div>
    <p class="subtitle">Your existing ${safeName} connection has saved permissions. Review them alongside newly requested permissions before continuing. Nothing changes unless you click Continue.</p>
    ${safeOrigin ? `<div class="badge verified">Verified domain: ${safeOrigin}</div>` : `<div class="badge unverified">Unverified app</div>`}
    ${safeRedirectHost ? `<p class="redirect-info">Redirects to <strong>${safeRedirectHost}</strong></p>` : ''}
    ${params.allLoopbackRedirects ? `<div class="warn" role="note">Local app warning: this app only redirects to a local loopback address (${safeRedirectHost || 'localhost'}). Only continue if you launched it yourself.</div>` : ''}
    ${safeErr ? `<div class="err" role="alert">${safeErr}</div>` : ''}
    <div class="step-card">
      <form id="confirm-upgrade-form" method="POST" action="/oauth/authorize/${safeTx}/confirm">
        <input type="hidden" name="consent_submitted" value="1" />
        <input type="hidden" name="confirm_token" value="${safeToken}" />
        <div class="consent-heading">Permissions</div>
        <div class="consent-group">${scopeOptionsHtml}</div>
        <div class="consent-heading">Memory kinds</div>
        <div class="consent-group">${memoryKindOptionsHtml}</div>
        <div class="btn-row">
          <button class="btn" type="submit" name="decision" value="continue">Continue to ${safeName}</button>
          <button class="btn-secondary" type="submit" name="decision" value="decline">Decline</button>
        </div>
      </form>
    </div>
    <p class="fine-print">Declining keeps your existing ${safeName} permissions unchanged.</p>
  </main>
</body>
</html>`;
}

function renderOAuthAuthorizeHtml(params: {
  transactionId: string;
  displayName: string;
  verifiedOrigin?: string;
  redirectUri?: string;
  allLoopbackRedirects?: boolean;
  walletUri?: string;
  walletApproved?: boolean;
  verificationSymbols?: ReadonlyArray<{ id: number; emoji: string; label: string }>;
  requestedScopes: string[];
  existingScopes?: string[];
  existingMemoryScopes?: ConnectorMemoryScope[];
  selectedScopes?: string[];
  selectedMemoryScopes?: ConnectorMemoryScope[];
  isUpgrade?: boolean;
  cspNonce: string;
  errorMessage?: string;
}): string {
  const safeName = escapeHtml(params.displayName);
  const safeTx = escapeHtml(params.transactionId);
  const safeWalletUri = params.walletUri ? escapeHtml(params.walletUri) : '';
  const safeScopes = escapeHtml(params.requestedScopes.map(formatOAuthScopeLabel).join(' · '));
  const safeOrigin = params.verifiedOrigin ? escapeHtml(params.verifiedOrigin) : '';
  const redirectHost = formatRedirectHost(params.redirectUri);
  const safeRedirectHost = redirectHost ? escapeHtml(redirectHost) : '';
  const safeErr = params.errorMessage ? escapeHtml(params.errorMessage) : '';
  const safeNonce = escapeHtml(params.cspNonce);
  const approved = Boolean(params.walletApproved);
  const isUpgrade = Boolean(params.isUpgrade);
  const existingScopeSet = new Set(params.existingScopes ?? []);
  const prefillScopeSet = isUpgrade
    ? new Set(buildUpgradePrefillScopes(params.existingScopes ?? [], params.requestedScopes))
    : undefined;
  const initialSymbols = params.verificationSymbols ?? [];
  const symbolsHtml = initialSymbols
    .map(
      s =>
        `<li class="symbol-card"><span class="symbol-emoji" aria-hidden="true">${escapeHtml(s.emoji)}</span><span class="symbol-label">${escapeHtml(s.label)}</span></li>`,
    )
    .join('');
  const initialApprovedScopes: string[] = [];
  const defaultConsentScopeSet = new Set<string>(DEFAULT_CONSENT_OAUTH_SCOPES);
  const selectedScopeSet =
    params.selectedScopes !== undefined ? new Set(params.selectedScopes) : undefined;
  const scopeOptionsHtml = OAUTH_SUPPORTED_SCOPES.map(scope => {
    const checked = selectedScopeSet
      ? selectedScopeSet.has(scope)
      : prefillScopeSet
        ? prefillScopeSet.has(scope)
        : defaultConsentScopeSet.has(scope);
    if (checked) initialApprovedScopes.push(scope);
    let tagHtml = '';
    if (isUpgrade && existingScopeSet.has(scope)) {
      tagHtml = ' <span class="opt-tag">allowed</span>';
    } else if (params.requestedScopes.includes(scope) && (isUpgrade || scope !== 'memory:read')) {
      tagHtml = ` <span class="opt-tag">${isUpgrade ? 'new · requested' : 'requested'}</span>`;
    }
    return `<label class="consent-row"><input type="checkbox" name="approved_scopes" value="${escapeHtml(scope)}" ${checked ? 'checked' : ''} /><span>${escapeHtml(formatOAuthScopeLabel(scope))}${tagHtml}</span></label>`;
  }).join('');
  const memSource = params.selectedMemoryScopes ?? params.existingMemoryScopes;
  const existingMemSet = memSource !== undefined ? new Set<string>(memSource) : undefined;
  const initialMemoryScopes: string[] = [];
  const memoryKindOptionsHtml = OAUTH_MEMORY_KIND_LABELS.map(item => {
    const checked = existingMemSet !== undefined
      ? existingMemSet.has('*') || existingMemSet.has(item.kind)
      : item.defaultChecked;
    if (checked) initialMemoryScopes.push(item.kind);
    return `<label class="consent-row"><input type="checkbox" name="allowed_memory_scopes" value="${escapeHtml(item.kind)}" ${checked ? 'checked' : ''} /><span>${escapeHtml(item.label)}</span></label>`;
  }).join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
  <title>Connect ${safeName} to Briand</title>
  <style>
    :root {
      --ink: #17182b; --ink-2: #474a60; --ink-3: #7a7d92; --indigo: #2f4bf0; --amber: #ffb627;
      --line: #ece5d8; --line-strong: #dcd2c0; --paper: #fbf8f2; --card: #ffffff; --step-bg: #fdfbf6;
      --badge-v-bg: #e4e9ff; --badge-v-ink: #2f4bf0; --badge-u-bg: #f6f1e7; --badge-u-ink: #474a60;
      --pill-bg: #fff0cc; --pill-ink: #8a4b06; --ok-bg: #dcf3e7; --ok-ink: #12684a;
      --err-bg: #fdeeea; --err-line: #f5d2c8; --err-ink: #9c3620; --input-bg: #ffffff;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --ink: #f4f0e7; --ink-2: #c5c6d8; --ink-3: #9093ad; --indigo: #4b66ff; --amber: #ffb627;
        --line: #2a2d47; --line-strong: #3b3f61; --paper: #121322; --card: #1b1d31; --step-bg: #232641;
        --badge-v-bg: #262b5a; --badge-v-ink: #b3bfff; --badge-u-bg: #232641; --badge-u-ink: #c5c6d8;
        --pill-bg: #3b2f12; --pill-ink: #ffcf73; --ok-bg: #153a2c; --ok-ink: #86e3ba;
        --err-bg: #3c1c17; --err-line: #6c3026; --err-ink: #ffb0a0; --input-bg: #121322;
      }
    }
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; background: var(--paper); color: var(--ink); margin: 0; padding: 2.5rem 1rem; }
    main { max-width: 470px; margin: 0 auto; background: var(--card); border: 1px solid var(--line); border-radius: 20px; padding: 1.9rem 1.75rem 1.5rem; box-shadow: 0 1px 2px rgba(23,24,43,.04), 0 18px 48px -20px rgba(23,24,43,.22); }
    .brand { display: flex; align-items: center; gap: .7rem; margin-bottom: 1.2rem; }
    .brand svg { width: 50px; height: 50px; }
    .brand-name { font-family: Georgia, 'Times New Roman', serif; font-weight: 700; font-size: 1.45rem; letter-spacing: -.02em; color: var(--ink); }
    .brand-name span { color: var(--amber); }
    h1 { font-family: Georgia, 'Times New Roman', serif; font-size: 1.5rem; line-height: 1.2; letter-spacing: -.015em; margin: 0 0 .5rem; }
    .subtitle { font-size: .93rem; color: var(--ink-2); margin: 0 0 1rem; line-height: 1.5; }
    .badge { display: inline-block; font-size: .76rem; font-weight: 650; padding: .24rem .7rem; border-radius: 999px; margin-bottom: .6rem; }
    .verified { background: var(--badge-v-bg); color: var(--badge-v-ink); }
    .unverified { background: var(--badge-u-bg); color: var(--badge-u-ink); }
    .step-card { background: var(--step-bg); border: 1px solid var(--line); border-radius: 14px; padding: 1rem 1.05rem; margin: .8rem 0; }
    .step-title { display: flex; align-items: center; gap: .55rem; font-weight: 700; font-size: .92rem; margin: 0 0 .45rem; }
    .step-number { display: inline-grid; place-items: center; width: 1.45rem; height: 1.45rem; border-radius: 50%; background: var(--indigo); color: #fff; font-size: .78rem; }
    .step-text { margin: 0 0 .8rem; font-size: .87rem; color: var(--ink-2); line-height: 1.45; }
    .status-pill { display: inline-flex; align-items: center; gap: .45rem; font-size: .82rem; font-weight: 600; padding: .35rem .75rem; border-radius: 99px; background: var(--pill-bg); color: var(--pill-ink); margin-top: .7rem; }
    .status-pill::before { content: ''; width: .45rem; height: .45rem; border-radius: 50%; background: var(--amber); }
    .status-pill.is-approved { background: var(--ok-bg); color: var(--ok-ink); margin-top: 0; }
    .status-pill.is-approved::before { display: none; }
    .status-pill.is-denied { background: var(--err-bg); color: var(--err-ink); }
    .status-pill.is-denied::before { display: none; }
    .btn { display: inline-flex; align-items: center; justify-content: center; background: linear-gradient(180deg, #4b66ff, #2f4bf0); color: #fff; text-decoration: none; border: none; border-radius: 11px; padding: .72rem 1.2rem; font-weight: 650; cursor: pointer; font-size: .95rem; box-shadow: inset 0 1px 0 rgba(255,255,255,.14), 0 1px 2px rgba(23,24,43,.2); }
    .btn:hover:not(:disabled) { filter: brightness(1.06); }
    .btn:disabled { opacity: .65; cursor: default; }
    .btn-row { display: flex; flex-wrap: wrap; gap: .55rem; align-items: center; }
    .btn-secondary { display: inline-flex; align-items: center; justify-content: center; background: var(--card); color: var(--ink); border: 1px solid var(--line-strong); border-radius: 11px; padding: .68rem 1rem; font-weight: 600; cursor: pointer; font-size: .88rem; }
    .btn-secondary:hover:not(:disabled) { filter: brightness(.97); }
    .symbol-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: .6rem; list-style: none; padding: 0; margin: .25rem 0 .85rem; }
    .symbol-card { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: .25rem; padding: .75rem .5rem; border-radius: 12px; background: var(--card); border: 1px solid var(--line-strong); }
    .symbol-emoji { font-size: 1.75rem; line-height: 1.1; }
    .symbol-label { font-size: .82rem; font-weight: 650; color: var(--ink); }
    .err { background: var(--err-bg); color: var(--err-ink); border: 1px solid var(--err-line); padding: .65rem .85rem; border-radius: 11px; margin-bottom: .85rem; font-size: .9rem; line-height: 1.45; }
    .warn { background: var(--pill-bg); color: var(--pill-ink); border: 1px solid var(--line-strong); padding: .65rem .85rem; border-radius: 11px; margin: .5rem 0 .85rem; font-size: .85rem; line-height: 1.45; }
    .redirect-info { font-size: .85rem; color: var(--ink-2); margin: 0 0 .7rem; line-height: 1.4; }
    .consent-group { display: flex; flex-direction: column; gap: .38rem; margin: .5rem 0 .8rem; }
    .consent-heading { font-size: .78rem; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--ink-3); margin: .65rem 0 .25rem; }
    .consent-row { display: flex; align-items: center; gap: .5rem; font-size: .86rem; color: var(--ink); cursor: pointer; }
    .opt-tag { font-size: .72rem; color: var(--ink-3); background: var(--badge-u-bg); padding: .1rem .4rem; border-radius: 999px; margin-left: .25rem; }
    .fine-print { font-size: .78rem; color: var(--ink-3); margin: .9rem 0 0; line-height: 1.5; }
  </style>
</head>
<body>
  <main>
    <div class="brand">${BRIAND_MARK_SVG}<span class="brand-name">Briand<span>.</span></span></div>
    <h1>Connect ${safeName} to Briand</h1>
    <p class="subtitle">${safeName} will be able to read the memories and collections you approve from your Enbox Node, and you can disconnect ${safeName} from Briand at any time.</p>
    ${
      safeOrigin
        ? `<div class="badge verified">Verified domain: ${safeOrigin}</div>`
        : `<div class="badge unverified">Unverified app</div>`
    }
    ${safeRedirectHost ? `<p class="redirect-info">Redirects to <strong>${safeRedirectHost}</strong></p>` : ''}
    ${
      params.allLoopbackRedirects
        ? `<div class="warn" role="note">Local app warning: this app only redirects to a local loopback address (${safeRedirectHost || 'localhost'}). Only continue if you launched it yourself.</div>`
        : ''
    }
    ${
      isUpgrade
        ? `<div class="warn" role="note">Updating permissions for your existing ${safeName} connection. Your existing permissions and newly requested permissions are pre-selected below.</div>`
        : ''
    }
    ${safeErr ? `<div class="err" role="alert">${safeErr}</div>` : ''}
    <div class="step-card">
      <div class="step-title"><span class="step-number">1</span> Approve in your Enbox Wallet</div>
      ${
        approved
          ? `<div><span id="wallet-status" class="status-pill is-approved">✓ Approved in Enbox Wallet</span></div>`
          : safeWalletUri
            ? `<p class="step-text">Open your wallet and choose what ${safeName} may use.</p>
      <div class="btn-row">
        <a class="btn" id="open-wallet-btn" href="${safeWalletUri}" target="_blank" rel="noopener noreferrer">Open Enbox Wallet</a>
        <button class="btn-secondary" id="copy-wallet-btn" type="button">Copy wallet link</button>
      </div>
      <div><span id="wallet-status" class="status-pill">Waiting for Enbox Wallet…</span></div>`
            : `<p class="step-text">Approve this request in the Enbox Wallet window you opened.</p>
      <div><span id="wallet-status" class="status-pill">Waiting for Enbox Wallet…</span></div>`
      }
    </div>
    <div class="step-card">
      <div class="step-title"><span class="step-number">2</span> Match 3 verification symbols</div>
      <p id="verify-hint" class="step-text">${initialSymbols.length === 3 ? 'Select these 3 matching symbols in your Enbox Wallet, then approve. This page will continue automatically.' : 'Open your Enbox Wallet — 3 verification symbols will appear here to confirm it’s you.'}</p>
      <ul id="verify-symbols" class="symbol-grid" aria-label="Verification symbols" ${initialSymbols.length === 3 ? '' : 'hidden'}>${symbolsHtml}</ul>
      <form id="verify-form" method="POST" action="/oauth/authorize/${safeTx}/verify" style="display:flex;flex-direction:column;gap:0.65rem;">
        <input type="hidden" name="consent_submitted" value="1" />
        <input type="hidden" id="consent-edited-input" name="consent_edited" value="0" />
        <input type="hidden" id="scopes-edited-input" name="scopes_edited" value="0" />
        <input type="hidden" id="memory-scopes-edited-input" name="memory_scopes_edited" value="0" />
        <input type="hidden" name="initial_approved_scopes" value="${escapeHtml(initialApprovedScopes.join(' '))}" />
        <input type="hidden" name="initial_memory_scopes" value="${escapeHtml(initialMemoryScopes.join(' '))}" />
        <input type="hidden" name="consent_mode" value="${isUpgrade ? 'upgrade_prefilled' : 'initial'}" />
        <div class="consent-heading">Choose what ${safeName} may do</div>
        <div class="consent-group">${scopeOptionsHtml}</div>
        <div class="consent-heading">Memory kinds</div>
        <div class="consent-group">${memoryKindOptionsHtml}</div>
        <div><button class="btn" id="connect-submit-btn" type="submit" ${approved ? '' : 'hidden'}>Continue to ${safeName}</button></div>
      </form>
    </div>
    <p class="fine-print">What ${safeName} asks to do: ${safeScopes}</p>
  </main>
  <script nonce="${safeNonce}">
    (function() {
      var txId = ${JSON.stringify(params.transactionId)};
      var walletUri = ${JSON.stringify(params.walletUri ?? '')};
      var openBtn = document.getElementById('open-wallet-btn');
      var copyBtn = document.getElementById('copy-wallet-btn');
      var statusEl = document.getElementById('wallet-status');
      var hintEl = document.getElementById('verify-hint');
      var symbolsEl = document.getElementById('verify-symbols');
      var formEl = document.getElementById('verify-form');
      var submitBtn = document.getElementById('connect-submit-btn');
      var ready = ${approved ? 'true' : 'false'};
      var upgradePrefilled = ${isUpgrade ? 'true' : 'false'};
      var consentEdited = false;
      var consentEditedInput = document.getElementById('consent-edited-input');
      var scopesEditedInput = document.getElementById('scopes-edited-input');
      var memoryEditedInput = document.getElementById('memory-scopes-edited-input');
      var submitted = false;
      if (formEl) {
        formEl.addEventListener('change', function(e) {
          consentEdited = true;
          if (consentEditedInput) consentEditedInput.value = '1';
          if (e && e.target && e.target.name === 'approved_scopes' && scopesEditedInput) {
            scopesEditedInput.value = '1';
          } else if (e && e.target && e.target.name === 'allowed_memory_scopes' && memoryEditedInput) {
            memoryEditedInput.value = '1';
          }
        });
      }
      function applyUpgradePrefill(prefillScopes, memScopes) {
        if (!formEl || !Array.isArray(prefillScopes)) return false;
        var changed = false;
        var scopeSet = {};
        for (var i = 0; i < prefillScopes.length; i++) scopeSet[prefillScopes[i]] = true;
        var scopeBoxes = formEl.querySelectorAll('input[name="approved_scopes"]');
        for (var j = 0; j < scopeBoxes.length; j++) {
          var shouldCheck = Boolean(scopeSet[scopeBoxes[j].value]);
          if (scopeBoxes[j].checked !== shouldCheck) {
            scopeBoxes[j].checked = shouldCheck;
            changed = true;
          }
        }
        if (Array.isArray(memScopes)) {
          var memSet = {};
          for (var k = 0; k < memScopes.length; k++) memSet[memScopes[k]] = true;
          var memBoxes = formEl.querySelectorAll('input[name="allowed_memory_scopes"]');
          for (var m = 0; m < memBoxes.length; m++) {
            var shouldCheckMem = Boolean(memSet['*'] || memSet[memBoxes[m].value]);
            if (memBoxes[m].checked !== shouldCheckMem) {
              memBoxes[m].checked = shouldCheckMem;
              changed = true;
            }
          }
        }
        upgradePrefilled = true;
        return changed;
      }
      function renderSymbols(symbols) {
        if (!symbolsEl || !Array.isArray(symbols) || symbols.length !== 3) return;
        symbolsEl.textContent = '';
        for (var i = 0; i < symbols.length; i++) {
          var item = symbols[i];
          var li = document.createElement('li');
          li.className = 'symbol-card';
          var emoji = document.createElement('span');
          emoji.className = 'symbol-emoji';
          emoji.setAttribute('aria-hidden', 'true');
          emoji.textContent = String(item.emoji || '');
          var label = document.createElement('span');
          label.className = 'symbol-label';
          label.textContent = String(item.label || '');
          li.appendChild(emoji);
          li.appendChild(label);
          symbolsEl.appendChild(li);
        }
        symbolsEl.hidden = false;
        if (hintEl) {
          hintEl.textContent = 'Select these 3 matching symbols in your Enbox Wallet, then approve. This page will continue automatically.';
        }
        if (statusEl && !ready) {
          statusEl.textContent = 'Match the 3 symbols in Enbox Wallet and approve…';
        }
      }
      function submitCompletion() {
        if (submitted || !formEl) return;
        submitted = true;
        if (submitBtn) {
          submitBtn.hidden = false;
          submitBtn.disabled = true;
          submitBtn.textContent = 'Connecting…';
        }
        formEl.submit();
      }
      if (openBtn && walletUri) {
        openBtn.addEventListener('click', function(ev) {
          try {
            var w = 480, h = 680;
            var left = Math.max(0, Math.round((window.screen.width - w) / 2));
            var top = Math.max(0, Math.round((window.screen.height - h) / 2));
            var popup = window.open(walletUri, 'enbox_wallet_oauth', 'width=' + w + ',height=' + h + ',left=' + left + ',top=' + top);
            if (popup) ev.preventDefault();
          } catch (e) {}
        });
      }
      if (copyBtn && walletUri) {
        copyBtn.addEventListener('click', function() {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(walletUri).then(function() {
              copyBtn.textContent = 'Copied link';
              setTimeout(function() { copyBtn.textContent = 'Copy wallet link'; }, 2000);
            }).catch(function() {});
          }
        });
      }
      if (formEl) {
        formEl.addEventListener('submit', function() {
          submitted = true;
          if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = 'Connecting…';
          }
        });
      }
      if (!ready) {
        var timer = setInterval(function() {
          fetch('/oauth/authorize/' + encodeURIComponent(txId) + '/status')
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(data) {
              if (!data) return;
              if (Array.isArray(data.verification_symbols) && data.verification_symbols.length === 3) {
                renderSymbols(data.verification_symbols);
              }
              if (data.has_wallet_response && !ready) {
                ready = true;
                clearInterval(timer);
                if (data.is_upgrade && Array.isArray(data.prefill_scopes) && !upgradePrefilled && !consentEdited) {
                  var changed = applyUpgradePrefill(data.prefill_scopes, data.existing_memory_scopes);
                  if (changed) {
                    if (statusEl) {
                      statusEl.textContent = '✓ Approved in Enbox Wallet — review the updated permissions below and click Continue.';
                      statusEl.className = 'status-pill is-approved';
                    }
                    if (submitBtn) {
                      submitBtn.hidden = false;
                      submitBtn.disabled = false;
                    }
                    return;
                  }
                }
                if (statusEl) {
                  statusEl.textContent = '✓ Approved in Enbox Wallet! Finishing connection…';
                  statusEl.className = 'status-pill is-approved';
                }
                submitCompletion();
              } else if (data.status === 'cancelled' || data.status === 'failed') {
                clearInterval(timer);
                if (statusEl) {
                  statusEl.textContent = 'Request cancelled in Enbox Wallet. Close this tab and try again.';
                  statusEl.className = 'status-pill is-denied';
                }
                if (submitBtn) submitBtn.disabled = true;
              } else if (data.status === 'expired' || data.status === 'exhausted') {
                clearInterval(timer);
                if (statusEl) {
                  statusEl.textContent = 'This sign-in request expired. Close this tab and start again.';
                  statusEl.className = 'status-pill is-denied';
                }
                if (submitBtn) submitBtn.disabled = true;
              } else if (data.status === 'completed') {
                clearInterval(timer);
              }
            })
            .catch(function() {});
        }, 1200);
      }
    })();
  </script>
</body>
</html>`;
}

export function mountRemoteMcpAndOAuthRoutes(
  app: express.Express,
  options: RemoteMcpRouterOptions,
): RemoteMcpBridgeRegistry {
  const { auth, oauthIssuer, safety } = options;
  const registry = new RemoteMcpBridgeRegistry(oauthIssuer, safety, {
    siteOrigin: options.siteOrigin,
    defaultDwnEndpoints: options.defaultDwnEndpoints,
    didResolver: options.didResolver,
    didDhtNetwork: options.didDhtNetwork,
    dwnRpcClient: options.dwnRpcClient,
    enclaveReadExecutor: options.enclaveReadExecutor,
    background: options.background,
    onStateDirty: options.onStateDirty,
    telemetryHeartbeatMs: options.telemetryHeartbeatMs,
    now: options.now,
  });
  const syntheticActorSet = new Set(
    (
      options.syntheticSmokeActors ??
      (process.env.BRIAND_SYNTHETIC_SMOKE_ACTORS || '')
        .split(/[\s,]+/)
    )
      .map(s => s.trim())
      .filter(Boolean),
  );
  // Classify traffic as synthetic ONLY for positively authenticated, explicitly allowlisted actors.
  // Never trust HTTP headers, User-Agent, query params, or connector displayName.
  const classifyLegacyTraffic = (
    entry?: Pick<ConnectorRegistrationEntry, 'ownerDid' | 'clientId'>,
  ): LegacyMcpTrafficClass => {
    if (!entry) return 'real';
    if (syntheticActorSet.has(entry.ownerDid) || syntheticActorSet.has(entry.clientId)) {
      return 'synthetic';
    }
    return 'real';
  };
  const recordLegacyHit = (
    entry: Pick<ConnectorRegistrationEntry, 'entryId' | 'ownerDid' | 'clientId'> | undefined,
    routeKind: LegacyMcpUrlRouteKind,
  ) => {
    registry.staging.recordLegacyUrlUsage(
      entry?.entryId || 'unauthenticated',
      routeKind,
      classifyLegacyTraffic(entry),
    );
  };
  app.locals.getLegacyMcpUrlUsage = (opts?: { sinceDayUtc?: string; entryId?: string }) =>
    registry.staging.listLegacyUrlUsage(opts);
  app.locals.getLegacyMcpTelemetryReport = (opts?: { days?: number; nowMs?: number }) =>
    registry.staging.getLegacyTelemetryReport(opts);
  const mcpRateLimits = new Map<string, { count: number; until: number }>();

  const checkMcpRateLimit = (key: string, limit = 120) => {
    const now = Date.now();
    if (mcpRateLimits.size >= 10_000) {
      for (const [k, v] of mcpRateLimits) {
        if (v.until <= now) mcpRateLimits.delete(k);
      }
      while (mcpRateLimits.size >= 10_000) {
        const oldest = mcpRateLimits.keys().next().value;
        if (oldest === undefined) break;
        mcpRateLimits.delete(oldest);
      }
    }
    let bucket = mcpRateLimits.get(key);
    if (!bucket || bucket.until <= now) {
      bucket = { count: 0, until: now + 60_000 };
      mcpRateLimits.set(key, bucket);
    }
    if (++bucket.count > limit) {
      throw new OAuthEnrollmentError('MCP rate limit exceeded.', 429, 'rate_limited');
    }
  };

  const setOAuthCorsHeaders = (res: Response) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
    res.setHeader('Access-Control-Max-Age', '600');
  };

  const browserWantsJson = (req: Request): boolean =>
    req.query.format === 'json' ||
    (typeof req.headers.accept === 'string' &&
      req.headers.accept.includes('application/json') &&
      !req.headers.accept.includes('text/html'));

  const assertBrowserOrigin = (req: Request): void => {
    const reqOrigin = req.headers.origin;
    if (reqOrigin !== undefined) {
      if (options.isAllowedOrigin && !options.isAllowedOrigin(reqOrigin)) {
        throw new OAuthEnrollmentError('Request origin is not allowed.', 403, 'access_denied');
      }
      resCorsOrigin(reqOrigin);
    } else if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('sec-fetch-site') === 'cross-site') {
      throw new OAuthEnrollmentError('Request origin is not allowed.', 403, 'access_denied');
    }
    function resCorsOrigin(_o: string) {}
  };

  const VALID_CONNECTOR_TOKEN_RE = /^[A-Za-z0-9._-]{16,4096}$/;

  // Public @enbox/connect v0.1.29 relay transport endpoints
  app.use(
    '/wallet/connect',
    createWalletConnectRoutes({
      store: oauthIssuer.walletTransactions,
      walletOrigins: options.walletOrigins,
      production: oauthIssuer.production,
    }),
  );

  // RFC 9728 Protected Resource Metadata + RFC 8414 / OIDC Discovery (never embeds personal tokens)
  const sendProtectedResourceMeta = (req: Request, res: Response) => {
    setOAuthCorsHeaders(res);
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    res.json(oauthIssuer.getProtectedResourceMetadata(baseUrl));
  };
  const sendOAuthCorsPreflight = (_req: Request, res: Response) => {
    setOAuthCorsHeaders(res);
    res.status(204).end();
  };
  app.options('/.well-known/oauth-protected-resource', sendOAuthCorsPreflight);
  app.options('/.well-known/oauth-protected-resource/mcp', sendOAuthCorsPreflight);
  app.options('/.well-known/oauth-protected-resource/mcp/c/:connectorToken', sendOAuthCorsPreflight);
  app.options('/.well-known/oauth-authorization-server', sendOAuthCorsPreflight);
  app.options('/.well-known/openid-configuration', sendOAuthCorsPreflight);
  app.get('/.well-known/oauth-protected-resource', sendProtectedResourceMeta);
  app.get('/.well-known/oauth-protected-resource/mcp', sendProtectedResourceMeta);
  app.get('/.well-known/oauth-protected-resource/mcp/c/:connectorToken', sendProtectedResourceMeta);

  const sendAuthServerMeta = (req: Request, res: Response) => {
    setOAuthCorsHeaders(res);
    res.json(oauthIssuer.getOpenIdConfiguration(resolveSafeBaseUrl(oauthIssuer, req)));
  };
  app.get('/.well-known/oauth-authorization-server', sendAuthServerMeta);
  app.get('/.well-known/openid-configuration', sendAuthServerMeta);

  const oauthRouter = express.Router();
  oauthRouter.use((req, res, next) => {
    if (['/jwks', '/revoke', '/register', '/token'].includes(req.path)) {
      setOAuthCorsHeaders(res);
      if (req.method === 'OPTIONS') return res.status(204).end();
    }
    next();
  });
  oauthRouter.use(express.json({ limit: '64kb' }));
  oauthRouter.use(express.urlencoded({ extended: false, limit: '64kb' }));

  oauthRouter.get('/jwks', async (_req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.json(await oauthIssuer.getJwks());
    } catch (err) {
      next(err);
    }
  });

  oauthRouter.post('/revoke', async (req, res, next) => {
    try {
      checkMcpRateLimit(`revoke:${req.ip || 'unknown'}`, 60);
      const body = (req.body || {}) as Record<string, unknown>;
      await oauthIssuer.revokeToken(
        String(body.token || ''),
        typeof body.token_type_hint === 'string' ? body.token_type_hint : undefined,
      );
      res.status(200).json({});
    } catch (err) {
      next(err);
    }
  });

  oauthRouter.post('/register', async (req, res, next) => {
    try {
      checkMcpRateLimit(`reg:${req.ip || 'unknown'}`, 60);
      const body = (req.body || {}) as Record<string, unknown>;
      const registered =
        typeof body.metadata_url === 'string' && body.metadata_url.trim()
          ? await oauthIssuer.connectController.registerCimdClient(body.metadata_url.trim())
          : oauthIssuer.connectController.registerDcrClient({
              client_name: typeof body.client_name === 'string' ? body.client_name : undefined,
              redirect_uris: Array.isArray(body.redirect_uris)
                ? body.redirect_uris.map(String)
                : [],
            });
      return res.status(201).json(formatRegisteredClient(registered));
    } catch (err) {
      next(err);
    }
  });

  // Standard OAuth 2.1 browser GET /oauth/authorize initiating @enbox/connect delegate-read ceremony
  oauthRouter.get('/authorize', async (req, res, next) => {
    const wantsJson = browserWantsJson(req);
    try {
      checkMcpRateLimit(`authz-get:${req.ip || 'unknown'}`, 60);
      const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
      const rawClientId = String(req.query.client_id || '').trim();
      const redirectUri = String(req.query.redirect_uri || '').trim();
      const responseType = String(req.query.response_type || 'code').trim();
      const codeChallenge = String(req.query.code_challenge || '').trim();
      const codeChallengeMethod = String(req.query.code_challenge_method || '').trim();
      const resource = String(req.query.resource || `${baseUrl}/mcp`).trim().replace(/\/+$/, '');
      const state = typeof req.query.state === 'string' && req.query.state ? req.query.state : undefined;
      const scopeRaw = typeof req.query.scope === 'string' ? req.query.scope : '';
      const requestedScopes = normalizeAndValidateOAuthScopes(
        scopeRaw ? scopeRaw.split(/\s+/).filter(Boolean) : undefined,
        { fallback: MINIMAL_INITIAL_OAUTH_SCOPES },
      );

      if (responseType !== 'code') {
        throw new OAuthEnrollmentError('response_type must be "code".', 400, 'unsupported_response_type');
      }
      if (codeChallengeMethod !== 'S256' || codeChallenge.length < 32) {
        throw new OAuthEnrollmentError('S256 PKCE code_challenge is required.', 400, 'invalid_request');
      }
      let parsedResource: URL | undefined;
      try {
        parsedResource = new URL(resource);
      } catch {
        parsedResource = undefined;
      }
      const baseOrigin = new URL(baseUrl).origin;
      const preSignedMatch = parsedResource ? /^\/mcp\/c\/([^/?#]+)$/.exec(parsedResource.pathname) : null;
      if (
        !parsedResource ||
        parsedResource.origin !== baseOrigin ||
        (parsedResource.pathname !== '/mcp' && !preSignedMatch)
      ) {
        throw new OAuthEnrollmentError('resource indicator must target /mcp.', 400, 'invalid_target');
      }

      let client = oauthIssuer.connectController.getClient(rawClientId);
      if (!client && rawClientId.startsWith('https://')) {
        client = await oauthIssuer.connectController.registerCimdClient(rawClientId);
      }
      if (!client) {
        throw new OAuthEnrollmentError('Unknown OAuth client_id.', 400, 'invalid_client');
      }
      if (!matchesRegisteredRedirectUri(client.redirectUris, redirectUri)) {
        throw new OAuthEnrollmentError(
          'redirect_uri does not match registered client redirect_uris.',
          400,
          'invalid_redirect_uri',
        );
      }

      if (preSignedMatch?.[1]) {
        let recorded = false;
        try {
          const issued = await oauthIssuer.issuePreSignedConnectorAuthCode({
            connectorToken: decodeURIComponent(preSignedMatch[1]),
            expectedBaseResource: `${baseUrl.replace(/\/+$/, '')}/mcp`,
            clientId: client.clientId,
            redirectUri,
            codeChallenge,
            resource,
            requestedScopes,
          });
          recordLegacyHit(issued.connectorEntry, 'presigned_authorize');
          recorded = true;
          const redirectTarget = new URL(issued.redirectUri);
          redirectTarget.searchParams.set('code', issued.code);
          if (state) {
            redirectTarget.searchParams.set('state', state);
          }
          redirectTarget.searchParams.set('iss', oauthIssuer.getOpenIdConfiguration(baseUrl).issuer);
          return res.redirect(303, redirectTarget.href);
        } catch (err) {
          if (!recorded) {
            recordLegacyHit(undefined, 'presigned_authorize');
          }
          throw err;
        }
      }

      const requestedProtocols =
        typeof req.query.protocols === 'string' && req.query.protocols.trim()
          ? req.query.protocols
              .split(',')
              .map(s => s.trim())
              .filter(Boolean)
          : [];

      const created = await oauthIssuer.walletTransactions.beginConnectTransaction({
        mode: 'delegate-read',
        appName: walletConnectAppName(client, redirectUri),
        scopeProtocols: requestedProtocols,
        transportBaseUrl: baseUrl,
        oauthBinding: {
          clientId: client.clientId,
          redirectUri,
          codeChallenge,
          codeChallengeMethod: 'S256',
          resource,
          ...(state ? { state } : {}),
          requestedScopes,
        },
      });

      if (wantsJson) {
        return res.status(200).json({
          transaction_id: created.transactionId,
          client_id: client.clientId,
          display_name: client.displayName,
          verified_origin: client.verifiedOrigin ?? null,
          redirect_host: formatRedirectHost(redirectUri) ?? null,
          wallet_uri: created.connectUri,
          request_uri: created.authorizeUrl,
          expires_at: new Date(created.expiresAt).toISOString(),
        });
      }

      const browserOwner = auth.account(req);
      const existingConn = browserOwner
        ? oauthIssuer.connectController.getConnectorByClient(browserOwner, client.clientId)
        : undefined;
      const activeExisting = existingConn && !existingConn.revokedAt ? existingConn : undefined;

      const cspNonce = randomBytes(16).toString('base64');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader(
        'Content-Security-Policy',
        `default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'nonce-${cspNonce}'; connect-src 'self'; ${buildAuthorizeFormActionCsp(redirectUri)}; frame-ancestors 'none'`,
      );
      return res.status(200).type('html').send(
        renderOAuthAuthorizeHtml({
          transactionId: created.transactionId,
          displayName: client.displayName,
          verifiedOrigin: client.verifiedOrigin,
          redirectUri,
          allLoopbackRedirects: isAllLoopbackRedirects(client.redirectUris),
          walletUri: created.connectUri,
          requestedScopes,
          ...(activeExisting
            ? {
                isUpgrade: true,
                existingScopes: activeExisting.grantedScopes ?? [],
                existingMemoryScopes: activeExisting.allowedMemoryScopes,
              }
            : {}),
          cspNonce,
        }),
      );
    } catch (err) {
      if (
        !wantsJson &&
        (err instanceof OAuthEnrollmentError ||
          err instanceof WalletConnectError ||
          err instanceof EntitlementError)
      ) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'none'",
        );
        return res.status(err.status).type('html').send(
          renderOAuthErrorHtml({
            title: 'Could not start connection',
            message: err.message,
          }),
        );
      }
      next(err);
    }
  });

  oauthRouter.get('/authorize/:transactionId/status', async (req, res, next) => {
    try {
      checkMcpRateLimit(`authz-status:${req.ip || 'unknown'}`, 120);
      const txId = String(req.params.transactionId || '');
      const status = oauthIssuer.walletTransactions.getTransactionStatus(txId);
      const browserOwner = auth.account(req);
      let upgradeInfo: {
        is_upgrade: boolean;
        existing_scopes: string[];
        prefill_scopes: string[];
        existing_memory_scopes: ConnectorMemoryScope[];
      } | undefined;
      // Never disclose existing permissions or prefill unless a verified Briand browser
      // session matches the verified callback owner. Verify the callback at most once.
      if (browserOwner && status.hasWalletResponse && status.oauthBinding) {
        let verifiedOwner: string | undefined;
        if (status.status === 'wallet_verified_pending_consent') {
          verifiedOwner = oauthIssuer.walletTransactions.getCachedVerifiedOwnerDid(txId);
        } else if (status.status === 'callback_received') {
          try {
            const verified = await oauthIssuer.walletTransactions.verifyWalletCallbackOnce({
              transactionId: txId,
              expectedOAuthBinding: status.oauthBinding,
            });
            verifiedOwner = verified.ownerDid;
          } catch {
            verifiedOwner = undefined;
          }
        }
        if (verifiedOwner && browserOwner === verifiedOwner) {
          const existing = oauthIssuer.connectController.getConnectorByClient(
            browserOwner,
            status.oauthBinding.clientId,
          );
          if (existing && !existing.revokedAt) {
            const existingScopes = existing.grantedScopes ?? [];
            upgradeInfo = {
              is_upgrade: true,
              existing_scopes: existingScopes,
              prefill_scopes: buildUpgradePrefillScopes(existingScopes, status.oauthBinding.requestedScopes),
              existing_memory_scopes: existing.allowedMemoryScopes,
            };
          }
        }
      }
      const latestStatus =
        browserOwner && status.status === 'callback_received'
          ? oauthIssuer.walletTransactions.getTransactionStatus(txId)
          : status;
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        transaction_id: latestStatus.transactionId,
        mode: latestStatus.mode,
        status: latestStatus.status,
        has_wallet_response: latestStatus.hasWalletResponse,
        verification_symbols: latestStatus.verificationSymbols ?? null,
        attempts_used: latestStatus.attemptsUsed,
        attempts_remaining: latestStatus.attemptsRemaining,
        expires_at: new Date(latestStatus.expiresAt).toISOString(),
        ...(upgradeInfo ?? {}),
      });
    } catch (err) {
      next(err);
    }
  });

  oauthRouter.post('/authorize/:transactionId/verify', async (req, res, next) => {
    const wantsJson =
      typeof req.headers.accept === 'string' &&
      req.headers.accept.includes('application/json') &&
      !req.headers.accept.includes('text/html');
    const txId = String(req.params.transactionId || '');
    try {
      checkMcpRateLimit(`authz-verify:${req.ip || 'unknown'}`, 30);
      const body = (req.body || {}) as Record<string, unknown>;
      const consentSubmitted = body.consent_submitted === '1' || body.consent_submitted === true;
      const consentMode = typeof body.consent_mode === 'string' ? body.consent_mode.trim() : '';
      const rawApprovedScopes =
        body.approved_scopes !== undefined
          ? parseScopeListInput(body.approved_scopes)
          : body.approvedScopes !== undefined
            ? parseScopeListInput(body.approvedScopes)
            : consentSubmitted
              ? []
              : undefined;
      const rawMemoryScopes =
        body.allowed_memory_scopes !== undefined
          ? parseScopeListInput(body.allowed_memory_scopes)
          : body.allowedMemoryScopes !== undefined
            ? parseScopeListInput(body.allowedMemoryScopes)
            : consentSubmitted
              ? []
              : undefined;

      // Step 1: verify wallet callback once without mutating grants or issuing a code.
      const callbackVerified = await oauthIssuer.verifyWalletConnectCallback({
        walletTransactionId: txId,
      });
      const browserOwner = auth.account(req);
      const isConfirmedUpgradeFromMatchingBrowser =
        consentMode === 'upgrade_prefilled' &&
        Boolean(browserOwner) &&
        browserOwner === callbackVerified.ownerDid;

      if (callbackVerified.isUpgrade && !isConfirmedUpgradeFromMatchingBrowser) {
        const existingScopes = callbackVerified.existingConnector?.grantedScopes ?? [];
        const existingMemoryScopes = callbackVerified.existingConnector?.allowedMemoryScopes ?? [];
        const prefillScopes = buildUpgradePrefillScopes(
          existingScopes,
          callbackVerified.binding.requestedScopes,
        );
        const consentEdited = body.consent_edited === '1' || body.consent_edited === true;
        const hasSplitFlags = body.scopes_edited !== undefined || body.memory_scopes_edited !== undefined;
        const scopesEdited = hasSplitFlags
          ? body.scopes_edited === '1' || body.scopes_edited === true
          : consentEdited && rawApprovedScopes !== undefined;
        const memoryEdited = hasSplitFlags
          ? body.memory_scopes_edited === '1' || body.memory_scopes_edited === true
          : consentEdited && (body.allowed_memory_scopes !== undefined || body.allowedMemoryScopes !== undefined);
        const rawInitialScopes =
          body.initial_approved_scopes !== undefined
            ? parseScopeListInput(body.initial_approved_scopes)
            : undefined;
        const rawInitialMemory =
          body.initial_memory_scopes !== undefined
            ? parseScopeListInput(body.initial_memory_scopes)
            : undefined;

        let selectedScopes: string[] = prefillScopes;
        if (scopesEdited && rawApprovedScopes !== undefined) {
          if (rawInitialScopes !== undefined) {
            const initialSet = new Set(rawInitialScopes);
            const postedSet = new Set(rawApprovedScopes);
            const added = rawApprovedScopes.filter(s => !initialSet.has(s));
            const removed = new Set(rawInitialScopes.filter(s => !postedSet.has(s)));
            selectedScopes = Array.from(new Set([...prefillScopes.filter(s => !removed.has(s)), ...added]));
          } else {
            selectedScopes = rawApprovedScopes;
          }
        }

        let selectedMemoryScopes: ConnectorMemoryScope[] = existingMemoryScopes;
        if (memoryEdited && rawMemoryScopes !== undefined) {
          if (rawInitialMemory !== undefined) {
            const allConcreteKinds: ConnectorMemoryScope[] = ['fact', 'preference', 'decision', 'constraint', 'session'];
            const baseMemory: ConnectorMemoryScope[] = existingMemoryScopes.includes('*')
              ? allConcreteKinds
              : [...existingMemoryScopes];
            const initialMemSet = new Set(rawInitialMemory);
            const postedMemSet = new Set(rawMemoryScopes);
            const addedMem = rawMemoryScopes.filter(s => !initialMemSet.has(s)) as ConnectorMemoryScope[];
            const removedMem = new Set(rawInitialMemory.filter(s => !postedMemSet.has(s)));
            selectedMemoryScopes = Array.from(new Set([...baseMemory.filter(s => !removedMem.has(s)), ...addedMem]));
          } else {
            selectedMemoryScopes = rawMemoryScopes as ConnectorMemoryScope[];
          }
        }
        const secureCookie = isSecureCookieRequest(req, oauthIssuer.production);
        const challenge = oauthIssuer.walletTransactions.issueUpgradeConfirmationChallenge({
          transactionId: txId,
          expectedOAuthBinding: callbackVerified.binding,
        });
        setUpgradeConfirmCookie(res, txId, challenge.browserNonce, secureCookie);
        res.setHeader('Cache-Control', 'no-store');
        if (wantsJson) {
          return res.status(200).json({
            status: 'wallet_verified_pending_consent',
            requires_consent_confirmation: true,
            transaction_id: txId,
            confirm_token: challenge.confirmToken,
            is_upgrade: true,
            existing_scopes: existingScopes,
            requested_scopes: callbackVerified.binding.requestedScopes,
            prefill_scopes: selectedScopes,
            existing_memory_scopes: selectedMemoryScopes,
          });
        }
        res.setHeader(
          'Content-Security-Policy',
          `default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; ${buildAuthorizeFormActionCsp(callbackVerified.binding.redirectUri)}; frame-ancestors 'none'`,
        );
        return res.status(200).type('html').send(
          renderOAuthUpgradeConfirmHtml({
            transactionId: txId,
            displayName: callbackVerified.client.displayName,
            verifiedOrigin: callbackVerified.client.verifiedOrigin,
            redirectUri: callbackVerified.binding.redirectUri,
            allLoopbackRedirects: isAllLoopbackRedirects(callbackVerified.client.redirectUris),
            confirmToken: challenge.confirmToken,
            existingScopes,
            requestedScopes: callbackVerified.binding.requestedScopes,
            selectedScopes,
            existingMemoryScopes,
            selectedMemoryScopes,
          }),
        );
      }

      if (rawApprovedScopes !== undefined || rawMemoryScopes !== undefined) {
        oauthIssuer.walletTransactions.setOwnerConsent(txId, {
          ...(rawApprovedScopes !== undefined ? { approvedScopes: rawApprovedScopes } : {}),
          ...(rawMemoryScopes !== undefined
            ? { allowedMemoryScopes: rawMemoryScopes as ConnectorMemoryScope[] }
            : {}),
        });
      }

      const verified = await oauthIssuer.finalizeVerifiedWalletConnectAndIssueCode({
        walletTransactionId: txId,
        expectedOAuthBinding: callbackVerified.binding,
        requireConfirmation: false,
        ...(rawApprovedScopes !== undefined ? { approvedScopes: rawApprovedScopes } : {}),
        ...(rawMemoryScopes !== undefined
          ? { allowedMemoryScopes: rawMemoryScopes as ConnectorMemoryScope[], explicitMemoryScopes: true }
          : { explicitMemoryScopes: false }),
      });
      const redirectTarget = new URL(verified.redirectUri);
      redirectTarget.searchParams.set('code', verified.code);
      if (verified.state) {
        redirectTarget.searchParams.set('state', verified.state);
      }
      redirectTarget.searchParams.set('iss', oauthIssuer.getOpenIdConfiguration(resolveSafeBaseUrl(oauthIssuer, req)).issuer);

      if (wantsJson) {
        return res.status(200).json({
          code: verified.code,
          redirect_uri: verified.redirectUri,
          redirect_to: redirectTarget.href,
          state: verified.state ?? null,
          owner_did: verified.ownerDid,
          entry_id: verified.connectorEntry.entryId,
          spiffe_id: verified.connectorEntry.spiffeId,
          grant_generation: verified.connectorEntry.grantGeneration,
        });
      }

      return res.redirect(303, redirectTarget.href);
    } catch (err) {
      if (err instanceof EntitlementError) {
        if (wantsJson) {
          return res.status(err.status).json({ error: err.code, error_description: err.message });
        }
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'none'");
        return res.status(err.status).type('html').send(
          renderOAuthErrorHtml({
            title: 'Connection could not be finished',
            message: err.message,
          }),
        );
      }
      if (!wantsJson && (err instanceof WalletConnectError || err instanceof OAuthEnrollmentError)) {
        const setHtmlHeaders = (nonce?: string, redirectUri?: string) => {
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader(
            'Content-Security-Policy',
            nonce
              ? `default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; ${buildAuthorizeFormActionCsp(redirectUri)}; frame-ancestors 'none'`
              : "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'none'",
          );
        };
        if (err instanceof OAuthEnrollmentError && err.code === 'invalid_scope') {
          let txStatus: ReturnType<typeof oauthIssuer.walletTransactions.getTransactionStatus> | undefined;
          try {
            txStatus = oauthIssuer.walletTransactions.getTransactionStatus(txId);
          } catch {
            txStatus = undefined;
          }
          if (
            txStatus &&
            txStatus.oauthBinding &&
            !['expired', 'exhausted', 'failed', 'completed', 'cancelled'].includes(txStatus.status)
          ) {
            const client = oauthIssuer.connectController.getClient(txStatus.oauthBinding.clientId);
            const verifiedOwner = oauthIssuer.walletTransactions.getCachedVerifiedOwnerDid(txId);
            const browserOwner = auth.account(req);
            const existingConn =
              browserOwner && verifiedOwner && browserOwner === verifiedOwner && client
                ? oauthIssuer.connectController.getConnectorByClient(verifiedOwner, client.clientId)
                : undefined;
            const activeExisting = existingConn && !existingConn.revokedAt ? existingConn : undefined;
            const body = (req.body || {}) as Record<string, unknown>;
            const consentSubmitted = body.consent_submitted === '1' || body.consent_submitted === true;
            const retryApprovedScopes =
              body.approved_scopes !== undefined
                ? parseScopeListInput(body.approved_scopes)
                : body.approvedScopes !== undefined
                  ? parseScopeListInput(body.approvedScopes)
                  : consentSubmitted
                    ? []
                    : undefined;
            const retryMemoryScopes =
              body.allowed_memory_scopes !== undefined
                ? parseScopeListInput(body.allowed_memory_scopes)
                : body.allowedMemoryScopes !== undefined
                  ? parseScopeListInput(body.allowedMemoryScopes)
                  : consentSubmitted
                    ? []
                    : undefined;
            const cspNonce = randomBytes(16).toString('base64');
            setHtmlHeaders(cspNonce, txStatus.oauthBinding.redirectUri);
            return res.status(err.status).type('html').send(
              renderOAuthAuthorizeHtml({
                transactionId: txStatus.transactionId,
                displayName: client?.displayName ?? 'Your AI tool',
                verifiedOrigin: client?.verifiedOrigin,
                redirectUri: txStatus.oauthBinding.redirectUri,
                allLoopbackRedirects: isAllLoopbackRedirects(client?.redirectUris),
                walletUri: txStatus.hasWalletResponse
                  ? undefined
                  : oauthIssuer.walletTransactions.getPendingWalletUri(txId),
                walletApproved: txStatus.hasWalletResponse,
                verificationSymbols: txStatus.verificationSymbols,
                requestedScopes: Array.isArray(txStatus.oauthBinding.requestedScopes)
                  ? txStatus.oauthBinding.requestedScopes
                  : [],
                isUpgrade: Boolean(activeExisting),
                existingScopes: activeExisting?.grantedScopes,
                existingMemoryScopes: activeExisting?.allowedMemoryScopes,
                selectedScopes: retryApprovedScopes ?? [],
                selectedMemoryScopes:
                  retryMemoryScopes !== undefined
                    ? (retryMemoryScopes as ConnectorMemoryScope[])
                    : activeExisting?.allowedMemoryScopes,
                cspNonce,
                errorMessage: err.message,
              }),
            );
          }
        }
        if (err instanceof WalletConnectError) {
          let txStatus: ReturnType<typeof oauthIssuer.walletTransactions.getTransactionStatus> | undefined;
          try {
            txStatus = oauthIssuer.walletTransactions.getTransactionStatus(txId);
          } catch {
            txStatus = undefined;
          }
          if (
            txStatus &&
            txStatus.oauthBinding &&
            !['expired', 'exhausted', 'failed', 'completed', 'cancelled'].includes(txStatus.status) &&
            txStatus.attemptsRemaining > 0
          ) {
            const client = oauthIssuer.connectController.getClient(txStatus.oauthBinding.clientId);
            const cspNonce = randomBytes(16).toString('base64');
            const friendlyMessage =
              err.code === 'connect-response-pending' || !txStatus.hasWalletResponse
                ? 'Finish matching the 3 symbols and approving in your Enbox Wallet first.'
                : err.code === 'wallet-verification-failed'
                  ? 'Wallet verification did not match. Please try again.'
                  : err.message;
            const scopes = Array.isArray(txStatus.oauthBinding.requestedScopes)
              ? txStatus.oauthBinding.requestedScopes
              : [];
            const walletUri = txStatus.hasWalletResponse
              ? undefined
              : oauthIssuer.walletTransactions.getPendingWalletUri(txId);
            setHtmlHeaders(cspNonce, txStatus.oauthBinding.redirectUri);
            return res.status(err.status).type('html').send(
              renderOAuthAuthorizeHtml({
                transactionId: txStatus.transactionId,
                displayName: client?.displayName ?? 'Your AI tool',
                verifiedOrigin: client?.verifiedOrigin,
                redirectUri: txStatus.oauthBinding.redirectUri,
                allLoopbackRedirects: isAllLoopbackRedirects(client?.redirectUris),
                walletUri,
                walletApproved: txStatus.hasWalletResponse,
                verificationSymbols: txStatus.verificationSymbols,
                requestedScopes: scopes,
                cspNonce,
                errorMessage: friendlyMessage,
              }),
            );
          }
        }
        setHtmlHeaders();
        return res.status(err.status).type('html').send(
          renderOAuthErrorHtml({
            title: err.code === 'verification-attempts-exhausted' ? 'Verification attempts exceeded' : 'Connection could not be finished',
            message:
              err.code === 'verification-attempts-exhausted'
                ? 'This sign-in request was closed after repeated verification failures.'
                : err.code === 'request-expired' || err.code === 'transaction-not-found'
                  ? 'This sign-in link expired or is no longer active.'
                  : err.message,
          }),
        );
      }
      next(err);
    }
  });

  const handleDeclineConfirmation = (
    res: Response,
    next: NextFunction,
    txId: string,
    confirmToken: string,
    browserNonce: string,
    wantsJson: boolean,
    secureCookie: boolean,
  ) => {
    try {
      oauthIssuer.walletTransactions.declinePendingConfirmation({
        transactionId: txId,
        confirmToken,
        browserNonce,
      });
      clearUpgradeConfirmCookie(res, txId, secureCookie);
      res.setHeader('Cache-Control', 'no-store');
      if (wantsJson) {
        return res.status(200).json({ status: 'cancelled', declined: true });
      }
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'none'",
      );
      return res.status(200).type('html').send(
        renderOAuthErrorHtml({
          title: 'Permission update declined',
          message: 'Your existing permissions were kept unchanged. You can close this tab.',
        }),
      );
    } catch (err) {
      if (!wantsJson && (err instanceof WalletConnectError || err instanceof OAuthEnrollmentError)) {
        clearUpgradeConfirmCookie(res, txId, secureCookie);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'none'",
        );
        return res.status(err.status).type('html').send(
          renderOAuthErrorHtml({
            title: 'Permission update could not be declined',
            message: err.message,
          }),
        );
      }
      return next(err);
    }
  };

  oauthRouter.post('/authorize/:transactionId/confirm', async (req, res, next) => {
    const wantsJson = browserWantsJson(req);
    const txId = String(req.params.transactionId || '');
    const secureCookie = isSecureCookieRequest(req, oauthIssuer.production);
    const body = (req.body || {}) as Record<string, unknown>;
    const confirmToken = String(body.confirm_token ?? body.confirmToken ?? '').trim();
    const browserNonce = parseCookieHeader(req, OAUTH_UPGRADE_CONFIRM_COOKIE) ?? '';
    const decision = String(body.decision ?? 'continue').trim().toLowerCase();
    const consentSubmitted = body.consent_submitted === '1' || body.consent_submitted === true;
    const rawApprovedScopes =
      body.approved_scopes !== undefined
        ? parseScopeListInput(body.approved_scopes)
        : body.approvedScopes !== undefined
          ? parseScopeListInput(body.approvedScopes)
          : consentSubmitted
            ? []
            : undefined;
    const rawMemoryScopes =
      body.allowed_memory_scopes !== undefined
        ? parseScopeListInput(body.allowed_memory_scopes)
        : body.allowedMemoryScopes !== undefined
          ? parseScopeListInput(body.allowedMemoryScopes)
          : consentSubmitted
            ? []
            : undefined;
    try {
      checkMcpRateLimit(`authz-confirm:${req.ip || 'unknown'}`, 30);
      if (decision === 'decline' || decision === 'cancel') {
        return handleDeclineConfirmation(res, next, txId, confirmToken, browserNonce, wantsJson, secureCookie);
      }

      const verified = await oauthIssuer.finalizeVerifiedWalletConnectAndIssueCode({
        walletTransactionId: txId,
        confirmToken,
        browserNonce,
        requireConfirmation: true,
        ...(rawApprovedScopes !== undefined ? { approvedScopes: rawApprovedScopes } : {}),
        ...(rawMemoryScopes !== undefined
          ? { allowedMemoryScopes: rawMemoryScopes as ConnectorMemoryScope[], explicitMemoryScopes: true }
          : { explicitMemoryScopes: false }),
      });

      clearUpgradeConfirmCookie(res, txId, secureCookie);
      const redirectTarget = new URL(verified.redirectUri);
      redirectTarget.searchParams.set('code', verified.code);
      if (verified.state) {
        redirectTarget.searchParams.set('state', verified.state);
      }
      redirectTarget.searchParams.set('iss', oauthIssuer.getOpenIdConfiguration(resolveSafeBaseUrl(oauthIssuer, req)).issuer);
      res.setHeader('Cache-Control', 'no-store');
      if (wantsJson) {
        return res.status(200).json({
          code: verified.code,
          redirect_uri: verified.redirectUri,
          redirect_to: redirectTarget.href,
          state: verified.state ?? null,
          owner_did: verified.ownerDid,
          entry_id: verified.connectorEntry.entryId,
          spiffe_id: verified.connectorEntry.spiffeId,
          grant_generation: verified.connectorEntry.grantGeneration,
        });
      }
      return res.redirect(303, redirectTarget.href);
    } catch (err) {
      if (!wantsJson && err instanceof OAuthEnrollmentError && err.code === 'invalid_scope') {
        const verifiedOwner = oauthIssuer.walletTransactions.getCachedVerifiedOwnerDid(txId);
        const txStatus = (() => {
          try { return oauthIssuer.walletTransactions.getTransactionStatus(txId); } catch { return undefined; }
        })();
        if (verifiedOwner && txStatus?.oauthBinding && txStatus.status === 'wallet_verified_pending_consent') {
          const existing = oauthIssuer.connectController.getConnectorByClient(
            verifiedOwner,
            txStatus.oauthBinding.clientId,
          );
          const client = oauthIssuer.connectController.getClient(txStatus.oauthBinding.clientId);
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader(
            'Content-Security-Policy',
            `default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; ${buildAuthorizeFormActionCsp(txStatus.oauthBinding.redirectUri)}; frame-ancestors 'none'`,
          );
          return res.status(err.status).type('html').send(
            renderOAuthUpgradeConfirmHtml({
              transactionId: txId,
              displayName: client?.displayName ?? 'Your AI tool',
              verifiedOrigin: client?.verifiedOrigin,
              redirectUri: txStatus.oauthBinding.redirectUri,
              allLoopbackRedirects: isAllLoopbackRedirects(client?.redirectUris),
              confirmToken,
              existingScopes: existing?.grantedScopes ?? [],
              requestedScopes: txStatus.oauthBinding.requestedScopes,
              selectedScopes: rawApprovedScopes ?? [],
              existingMemoryScopes: existing?.allowedMemoryScopes ?? [],
              selectedMemoryScopes:
                rawMemoryScopes !== undefined
                  ? (rawMemoryScopes as ConnectorMemoryScope[])
                  : existing?.allowedMemoryScopes ?? [],
              errorMessage: err.message,
            }),
          );
        }
      }
      if (!wantsJson && (err instanceof WalletConnectError || err instanceof OAuthEnrollmentError || err instanceof EntitlementError)) {
        clearUpgradeConfirmCookie(res, txId, secureCookie);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'none'",
        );
        return res.status(err.status).type('html').send(
          renderOAuthErrorHtml({
            title: 'Permission update could not be completed',
            message: err.message,
          }),
        );
      }
      next(err);
    }
  });

  oauthRouter.post('/authorize/:transactionId/cancel', (req, res, next) => {
    const wantsJson = browserWantsJson(req);
    const txId = String(req.params.transactionId || '');
    const secureCookie = isSecureCookieRequest(req, oauthIssuer.production);
    try {
      checkMcpRateLimit(`authz-cancel:${req.ip || 'unknown'}`, 30);
    } catch (err) {
      return next(err);
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const confirmToken = String(body.confirm_token ?? body.confirmToken ?? '').trim();
    const browserNonce = parseCookieHeader(req, OAUTH_UPGRADE_CONFIRM_COOKIE) ?? '';
    return handleDeclineConfirmation(res, next, txId, confirmToken, browserNonce, wantsJson, secureCookie);
  });

  // Programmatic enrollment initiation (never accepts caller-chosen PIN)
  oauthRouter.post('/authorize', async (req, res, next) => {
    try {
      checkMcpRateLimit(`authz:${req.ip || 'unknown'}`, 60);
      const body = (req.body || {}) as Record<string, unknown>;
      let rawClientId = String(body.client_id || '').trim();
      if (rawClientId.startsWith('https://') && !oauthIssuer.connectController.getClient(rawClientId)) {
        const cimd = await oauthIssuer.connectController.registerCimdClient(rawClientId);
        rawClientId = cimd.clientId;
      }
      const tx = oauthIssuer.connectController.startEnrollmentTransaction({
        clientId: rawClientId,
        redirectUri: String(body.redirect_uri || ''),
        codeChallenge: String(body.code_challenge || ''),
        codeChallengeMethod: String(body.code_challenge_method || ''),
        resource: String(body.resource || ''),
        state: typeof body.state === 'string' ? body.state : undefined,
        requestedScopes:
          typeof body.scope === 'string'
            ? body.scope.split(/\s+/).filter(Boolean)
            : Array.isArray(body.scopes)
              ? body.scopes.map(String)
              : undefined,
      });
      res.status(201).json({
        transaction_id: tx.transactionId,
        client_id: tx.clientId,
        display_name: tx.displayName,
        verified_origin: tx.verifiedOrigin ?? null,
        max_pin_attempts: tx.maxPinAttempts,
        expires_at: tx.expiresAt,
      });
    } catch (err) {
      next(err);
    }
  });

  // Browser-authenticated retrieval of the server-generated 4-digit enrollment PIN
  oauthRouter.get('/authorize/:transactionId/challenge', async (req, res, next) => {
    try {
      assertBrowserOrigin(req);
      checkMcpRateLimit(`challenge:${req.ip || 'unknown'}`, 60);
      const callerOwnerDid = await auth.requireManagement(req, { fresh: true });
      const { transaction, pin } =
        oauthIssuer.connectController.readChallengeForAuthenticatedOwner(
          String(req.params.transactionId || ''),
          callerOwnerDid,
        );
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        transaction_id: transaction.transactionId,
        pin,
        client_id: transaction.clientId,
        display_name: transaction.displayName,
        verified_origin: transaction.verifiedOrigin ?? null,
        expires_at: transaction.expiresAt,
      });
    } catch (err) {
      next(err);
    }
  });

  // Cryptographically authenticated enrollment approval (requires verified claim_token OR authenticated management browser session)
  oauthRouter.post('/authorize/:transactionId/approve', async (req, res, next) => {
    try {
      checkMcpRateLimit(`approve:${req.ip || 'unknown'}`, 30);
      const body = (req.body || {}) as Record<string, unknown>;
      const enrollmentTxId = String(req.params.transactionId || '');

      // Path 1: Verified @enbox/connect claim_token + wallet_transaction_id
      if (
        typeof body.claim_token === 'string' &&
        body.claim_token.trim() &&
        typeof body.wallet_transaction_id === 'string' &&
        body.wallet_transaction_id.trim()
      ) {
        const approvedScopes =
          body.approved_scopes !== undefined
            ? parseScopeListInput(body.approved_scopes)
            : body.approvedScopes !== undefined
              ? parseScopeListInput(body.approvedScopes)
              : undefined;
        const claimedApproval = await oauthIssuer.approveEnrollmentWithClaimToken({
          enrollmentTransactionId: enrollmentTxId,
          walletTransactionId: body.wallet_transaction_id.trim(),
          claimToken: body.claim_token.trim(),
          allowedProtocols: Array.isArray(body.allowed_protocols)
            ? body.allowed_protocols.map(String)
            : undefined,
          allowedMemoryScopes: Array.isArray(body.allowed_memory_scopes)
            ? (body.allowed_memory_scopes.map(String) as ConnectorMemoryScope[])
            : undefined,
          ...(approvedScopes !== undefined ? { approvedScopes } : {}),
        });
        return res.json({
          code: claimedApproval.code,
          redirect_uri: claimedApproval.redirectUri,
          state: claimedApproval.state ?? null,
          entry_id: claimedApproval.connectorEntry.entryId,
          spiffe_id: claimedApproval.connectorEntry.spiffeId,
          grant_generation: claimedApproval.connectorEntry.grantGeneration,
        });
      }

      // Path 2: Authenticated browser management session proving ownership of ownerDid
      assertBrowserOrigin(req);
      const authenticatedDid = await auth.requireManagement(req, { fresh: true });
      const suppliedOwnerDid =
        typeof body.owner_did === 'string' && body.owner_did.trim()
          ? body.owner_did.trim()
          : authenticatedDid;
      if (suppliedOwnerDid !== authenticatedDid) {
        throw new OAuthEnrollmentError(
          'owner_did does not match authenticated browser session.',
          403,
          'access_denied',
        );
      }

      const approvedScopes =
        body.approved_scopes !== undefined
          ? parseScopeListInput(body.approved_scopes)
          : body.approvedScopes !== undefined
            ? parseScopeListInput(body.approvedScopes)
            : undefined;
      const approved = await oauthIssuer.approveEnrollmentAndIssueCode({
        transactionId: enrollmentTxId,
        pin: String(body.pin || ''),
        ownerDid: authenticatedDid,
        allowedProtocols: Array.isArray(body.allowed_protocols)
          ? body.allowed_protocols.map(String)
          : undefined,
        allowedMemoryScopes: Array.isArray(body.allowed_memory_scopes)
          ? (body.allowed_memory_scopes.map(String) as ConnectorMemoryScope[])
          : undefined,
        ...(approvedScopes !== undefined ? { approvedScopes } : {}),
        delegatedGrant:
          body.delegated_grant && typeof body.delegated_grant === 'object'
            ? (body.delegated_grant as Record<string, unknown>)
            : undefined,
      });

      return res.json({
        code: approved.code,
        redirect_uri: approved.redirectUri,
        state: approved.state ?? null,
        entry_id: approved.connectorEntry.entryId,
        spiffe_id: approved.connectorEntry.spiffeId,
        grant_generation: approved.connectorEntry.grantGeneration,
      });
    } catch (err) {
      next(err);
    }
  });

  oauthRouter.post('/token', async (req, res, next) => {
    try {
      checkMcpRateLimit(`token:${req.ip || 'unknown'}`, 60);
      const body = (req.body || {}) as Record<string, unknown>;
      let clientId = String(body.client_id || '').trim();
      if (!clientId && typeof req.headers.authorization === 'string') {
        const basicMatch = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(req.headers.authorization.trim());
        if (basicMatch) {
          const decoded = Buffer.from(basicMatch[1], 'base64').toString('utf8');
          const colonIdx = decoded.indexOf(':');
          const rawBasicId = colonIdx >= 0 ? decoded.slice(0, colonIdx) : decoded;
          try {
            clientId = decodeURIComponent(rawBasicId).trim();
          } catch {
            clientId = rawBasicId.trim();
          }
        }
      }
      const grantType = String(body.grant_type || '');
      if (grantType === 'authorization_code') {
        const tokens = await oauthIssuer.exchangeAuthorizationCode({
          code: String(body.code || ''),
          clientId,
          redirectUri: String(body.redirect_uri || ''),
          codeVerifier: String(body.code_verifier || ''),
          resource: String(body.resource || ''),
        });
        res.setHeader('Cache-Control', 'no-store');
        return res.json(tokens);
      }
      if (grantType === 'refresh_token') {
        const tokens = await oauthIssuer.rotateRefreshToken({
          refreshToken: String(body.refresh_token || ''),
          clientId,
          resource: String(body.resource || ''),
        });
        res.setHeader('Cache-Control', 'no-store');
        return res.json(tokens);
      }
      throw new OAuthEnrollmentError(
        'Unsupported grant_type; expected authorization_code or refresh_token.',
        400,
        'unsupported_grant_type',
      );
    } catch (err) {
      next(err);
    }
  });

  oauthRouter.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (['/jwks', '/revoke', '/register', '/token'].includes(req.path)) {
      setOAuthCorsHeaders(res);
    }
    if (err instanceof InferenceAuthenticationError) {
      return res.status(err.status).json({
        error: err.code || (err.status === 401 ? 'unauthorized' : 'access_denied'),
        error_description: err.message,
      });
    }
    if (err instanceof TurnError) {
      return res.status(err.status).json({
        error: err.status === 401 ? 'unauthorized' : err.status === 403 ? 'access_denied' : 'invalid_request',
        error_description: err.message,
      });
    }
    if (err instanceof WalletConnectError) {
      return res.status(err.status).json({
        error: err.code,
        error_description: err.message,
      });
    }
    if (err instanceof OAuthEnrollmentError) {
      return res.status(err.status).json({
        error: err.code,
        error_description: err.message,
      });
    }
    return res.status(500).json({
      error: 'server_error',
      error_description: err instanceof Error ? err.message : 'OAuth request failed.',
    });
  });

  app.use('/oauth', oauthRouter);

  const isAllowedMcpOrigin = (reqOrigin: string): boolean => {
    const trimmed = reqOrigin.trim();
    if (!trimmed || trimmed === 'null') return false;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return false;
    }
    if (parsed.origin !== trimmed) return false;
    if (options.isAllowedOrigin?.(trimmed)) return true;
    if (MCP_TRUSTED_BROWSER_ORIGINS.has(trimmed)) return true;
    if (
      !oauthIssuer.production &&
      parsed.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname)
    ) {
      return true;
    }
    return false;
  };

  const applyMcpCorsAndCheckOrigin = (req: Request, res: Response): boolean => {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name',
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Mcp-Session-Id, WWW-Authenticate, Retry-After, MCP-Protocol-Version',
    );
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader('Cache-Control', 'private, no-store');
    const reqOrigin = req.headers.origin;
    if (typeof reqOrigin === 'string') {
      res.setHeader('Vary', 'Origin');
      if (!isAllowedMcpOrigin(reqOrigin)) {
        return false;
      }
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
    }
    return true;
  };

  const formatInsufficientScopeWwwAuthenticate = (
    metaUrl: string,
    requiredScope: string | undefined,
    description: string,
    order: 'standard' | 'openai' = 'standard',
  ): string => {
    const safeScope = requiredScope ? requiredScope.replace(/["\\\r\n]/g, '') : '';
    const safeDesc = description.replace(/["\\\r\n]/g, ' ').trim().slice(0, 240);
    const scopeAttr = safeScope ? `, scope="${safeScope}"` : '';
    const descAttr = safeDesc ? `, error_description="${safeDesc}"` : '';
    if (order === 'openai') {
      return `Bearer resource_metadata="${metaUrl}", error="insufficient_scope"${scopeAttr}${descAttr}`;
    }
    return `Bearer error="insufficient_scope"${scopeAttr}, resource_metadata="${metaUrl}"${descAttr}`;
  };

  const sendMcpErrorResponse = (
    req: Request,
    res: Response,
    err: unknown,
    baseUrl: string,
    fallbackMessage = 'MCP execution failed.',
  ) => {
    applyMcpCorsAndCheckOrigin(req, res);
    const metaUrl = `${baseUrl}/.well-known/oauth-protected-resource`;
    if (err instanceof MemoryMcpError && err.code === 'INSUFFICIENT_SCOPE') {
      res.setHeader(
        'WWW-Authenticate',
        formatInsufficientScopeWwwAuthenticate(metaUrl, err.requiredScope, err.message, 'standard'),
      );
      return res.status(403).json({
        error: 'insufficient_scope',
        error_description: err.message,
        ...(err.requiredScope ? { scope: err.requiredScope } : {}),
      });
    }
    if (err instanceof OAuthEnrollmentError || err instanceof MemoryMcpError) {
      if (err.status === 401) {
        res.setHeader(
          'WWW-Authenticate',
          err.code === 'missing_token'
            ? `Bearer resource_metadata="${metaUrl}", scope="memory:read"`
            : `Bearer error="invalid_token", resource_metadata="${metaUrl}", scope="memory:read"`,
        );
      }
      return res.status(err.status).json({
        error: err.code === 'missing_token' ? 'invalid_token' : err.code,
        error_description: err.message,
      });
    }
    return res.status(500).json({
      error: 'mcp_error',
      error_description: err instanceof Error ? err.message : fallbackMessage,
    });
  };

  const parseMcpJson = express.json({ limit: '2mb' });
  const mcpJsonMiddleware = (req: Request, res: Response, next: NextFunction) => {
    if (!applyMcpCorsAndCheckOrigin(req, res)) {
      return res.status(403).json({
        error: 'invalid_origin',
        error_description: 'Request Origin is not allowed for MCP requests.',
      });
    }
    parseMcpJson(req, res, err => {
      if (!err) return next();
      applyMcpCorsAndCheckOrigin(req, res);
      const errObj = err as { status?: number; statusCode?: number; type?: string };
      const tooLarge = errObj.status === 413 || errObj.statusCode === 413 || errObj.type === 'entity.too.large';
      return res.status(tooLarge ? 413 : 400).json({
        error: tooLarge ? 'payload_too_large' : 'invalid_json',
        error_description: tooLarge ? 'Request payload exceeds 2 MiB limit.' : 'Malformed JSON request body.',
      });
    });
  };

  const dispatchMcpRequest = async (
    req: Request,
    res: Response,
    token: string,
    baseUrl: string,
    dispatchOptions?: { onVerified?: (entry: ConnectorRegistrationEntry) => void },
  ) => {
    if (!applyMcpCorsAndCheckOrigin(req, res)) {
      return res.status(403).json({
        error: 'invalid_origin',
        error_description: 'Request Origin is not allowed for MCP requests.',
      });
    }
    const expectedResource = `${baseUrl}/mcp`;
    const { claims, connectorEntry } = await oauthIssuer.verifyAccessToken(
      token,
      expectedResource,
    );
    dispatchOptions?.onVerified?.(connectorEntry);
    checkMcpRateLimit(`mcp-conn:${connectorEntry.entryId}`, 120);
    checkMcpRateLimit(`mcp-owner:${connectorEntry.ownerDid}`, 300);

    if (Array.isArray(req.body) || !isRecord(req.body)) {
      return res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Expected a single JSON-RPC request object.' },
      });
    }

    const body = req.body as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(body, 'id');
    const requestId = hasId ? (body.id as string | number | null) : null;
    const isJsonRpc = body.jsonrpc === '2.0';
    const method = typeof body.method === 'string' ? body.method : undefined;
    const params = isRecord(body.params) ? body.params : {};
    const requestMeta = isRecord(params._meta) ? params._meta : {};

    // Validate routing and protocol-version headers BEFORE any method or tool dispatch.
    const headerVersionRaw = req.get('mcp-protocol-version')?.trim() || '';
    const metaVersionRaw =
      typeof requestMeta['io.modelcontextprotocol/protocolVersion'] === 'string'
        ? requestMeta['io.modelcontextprotocol/protocolVersion'].trim()
        : '';
    if (headerVersionRaw && metaVersionRaw && headerVersionRaw !== metaVersionRaw) {
      return res.status(400).json({
        jsonrpc: '2.0',
        id: requestId,
        error: {
          code: -32020,
          message: 'HeaderMismatch: MCP-Protocol-Version does not match _meta protocolVersion.',
          data: {
            reason: 'HeaderMismatch',
            header: 'MCP-Protocol-Version',
            supported: [...SUPPORTED_MCP_VERSIONS],
          },
        },
      });
    }
    if (headerVersionRaw && !SUPPORTED_MCP_VERSIONS.includes(headerVersionRaw)) {
      return res.status(400).json({
        jsonrpc: '2.0',
        id: requestId,
        error: {
          code: -32022,
          message: `Unsupported MCP-Protocol-Version "${headerVersionRaw}".`,
          data: {
            requested: headerVersionRaw,
            supported: [...SUPPORTED_MCP_VERSIONS],
          },
        },
      });
    }
    if (metaVersionRaw && !SUPPORTED_MCP_VERSIONS.includes(metaVersionRaw)) {
      return res.status(400).json({
        jsonrpc: '2.0',
        id: requestId,
        error: {
          code: -32022,
          message: `Unsupported protocol version "${metaVersionRaw}".`,
          data: {
            requested: metaVersionRaw,
            supported: [...SUPPORTED_MCP_VERSIONS],
          },
        },
      });
    }

    const requestedVersion = metaVersionRaw || headerVersionRaw;
    const stateless = requestedVersion === STATELESS_MCP_VERSION;
    const registeredClient = oauthIssuer.connectController.getClient(connectorEntry.clientId);
    const reqUserAgent = req.get('user-agent') ?? '';
    // Exempt pre-existing installed .mcpb bundles (dynamic "Claude Desktop" + loopback redirects without v2 UA)
    // from strict 2026-07-28 header/_meta enforcement until those bundles are updated or retired.
    const isLegacyMcpbBridge =
      !reqUserAgent.startsWith('briand-mcpb-bridge/2') &&
      registeredClient?.registrationKind === 'dcr' &&
      registeredClient.displayName === 'Claude Desktop' &&
      isAllLoopbackRedirects(registeredClient.redirectUris);

    const headerMethodRaw = req.get('mcp-method')?.trim() || '';
    if (headerMethodRaw && (!isJsonRpc || headerMethodRaw !== method)) {
      return res.status(400).json({
        jsonrpc: '2.0',
        id: requestId,
        error: {
          code: -32020,
          message: 'HeaderMismatch: Mcp-Method header does not match JSON-RPC method.',
          data: { reason: 'HeaderMismatch', header: 'Mcp-Method' },
        },
      });
    }

    const headerNameRaw = req.get('mcp-name')?.trim() || '';
    const isNamedMethod = isJsonRpc && (method === 'tools/call' || method === 'prompts/get' || method === 'resources/read');
    let expectedTargetName = '';
    if (isJsonRpc && (method === 'tools/call' || method === 'prompts/get')) {
      expectedTargetName = typeof params.name === 'string' ? params.name : '';
    } else if (isJsonRpc && method === 'resources/read') {
      expectedTargetName = typeof params.uri === 'string' ? params.uri : '';
    }
    if (headerNameRaw) {
      if (!expectedTargetName || !matchesMcpNameHeader(headerNameRaw, expectedTargetName, stateless)) {
        return res.status(400).json({
          jsonrpc: '2.0',
          id: requestId,
          error: {
            code: -32020,
            message: 'HeaderMismatch: Mcp-Name header does not match the request target.',
            data: { reason: 'HeaderMismatch', header: 'Mcp-Name' },
          },
        });
      }
    }

    if (stateless && isJsonRpc && !isLegacyMcpbBridge) {
      if (!headerVersionRaw) {
        return res.status(400).json({
          jsonrpc: '2.0',
          id: requestId,
          error: {
            code: -32020,
            message: 'HeaderMismatch: MCP-Protocol-Version header is required on 2026-07-28 requests.',
            data: { reason: 'HeaderMismatch', header: 'MCP-Protocol-Version' },
          },
        });
      }
      if (!headerMethodRaw) {
        return res.status(400).json({
          jsonrpc: '2.0',
          id: requestId,
          error: {
            code: -32020,
            message: 'HeaderMismatch: Mcp-Method header is required on 2026-07-28 requests.',
            data: { reason: 'HeaderMismatch', header: 'Mcp-Method' },
          },
        });
      }
      if (isNamedMethod && !headerNameRaw) {
        return res.status(400).json({
          jsonrpc: '2.0',
          id: requestId,
          error: {
            code: -32020,
            message: 'HeaderMismatch: Mcp-Name header is required for tools/call, resources/read, and prompts/get on 2026-07-28 requests.',
            data: { reason: 'HeaderMismatch', header: 'Mcp-Name' },
          },
        });
      }
      const isNotificationReq = typeof method === 'string' && method.startsWith('notifications/') && !hasId;
      if (!isNotificationReq && method && STATELESS_ALLOWED_RPC_METHODS.has(method)) {
        const hasMetaVersion = metaVersionRaw === STATELESS_MCP_VERSION;
        const hasClientCaps = isRecord(requestMeta['io.modelcontextprotocol/clientCapabilities']);
        if (!hasMetaVersion || !hasClientCaps) {
          return res.status(400).json({
            jsonrpc: '2.0',
            id: requestId,
            error: {
              code: -32602,
              message:
                'Invalid params: 2026-07-28 requests require _meta["io.modelcontextprotocol/protocolVersion"] and _meta["io.modelcontextprotocol/clientCapabilities"].',
            },
          });
        }
      }
    }

    // Isolate legacy non-RPC compatibility format (`{ tool: string, arguments?: object }`)
    // strictly from JSON-RPC dispatch so unknown RPC methods can never invoke tools.
    if (!isJsonRpc) {
      const isCompatToolCall =
        body.jsonrpc === undefined &&
        body.method === undefined &&
        typeof body.tool === 'string' &&
        body.tool.trim().length > 0;
      if (!isCompatToolCall) {
        return res.status(400).json({
          error: 'invalid_request',
          error_description: 'Expected a JSON-RPC 2.0 request.',
        });
      }
      const compatTool = String(body.tool).trim();
      const compatArgs = isRecord(body.arguments) ? body.arguments : {};
      const mcpServer = await registry.getServerForConnector(
        connectorEntry.ownerDid,
        connectorEntry.entryId,
      );
      const grantedScopes = String(claims.scope || '').split(/\s+/).filter(Boolean);
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on('close', onClose);
      try {
        const output = await mcpServer.callTool(compatTool, compatArgs, {
          expectedGrantGeneration: claims.grant_generation,
          grantedScopes,
          signal: controller.signal,
        });
        return res.json(output);
      } finally {
        res.off('close', onClose);
      }
    }

    if (!method) {
      return res.status(400).json({
        jsonrpc: '2.0',
        id: requestId,
        error: { code: -32600, message: 'JSON-RPC method is required.' },
      });
    }

    const isNotification = !hasId;
    if (isNotification) {
      if (!stateless && method.startsWith('notifications/')) {
        return res.status(202).end();
      }
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return res.status(202).end();
      }
      return res.status(400).json({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32601, message: `Unsupported notification: ${method}` },
      });
    }

    const allowedMethods = stateless ? STATELESS_ALLOWED_RPC_METHODS : HANDSHAKE_ALLOWED_RPC_METHODS;
    if (!allowedMethods.has(method)) {
      return res.status(stateless ? 404 : 200).json({
        jsonrpc: '2.0',
        id: requestId,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }

    const mcpServer = await registry.getServerForConnector(
      connectorEntry.ownerDid,
      connectorEntry.entryId,
    );
    const clientCapabilities = isRecord(requestMeta['io.modelcontextprotocol/clientCapabilities'])
      ? requestMeta['io.modelcontextprotocol/clientCapabilities']
      : {};
    const serverInfo = buildMcpServerInfo(baseUrl);
    const reply = (result: Record<string, unknown>) =>
      res.json({
        jsonrpc: '2.0',
        id: requestId,
        result: stateless
          ? {
              resultType: 'complete',
              ...result,
              _meta: {
                ...(isRecord(result._meta) ? result._meta : {}),
                'io.modelcontextprotocol/serverInfo': serverInfo,
              },
            }
          : result,
      });
    const capabilities = {
      tools: { listChanged: false },
      prompts: { listChanged: false },
      resources: {},
      extensions: { [MCP_APPS_EXTENSION]: {} },
    };

    if (method === 'initialize') {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26';
      const negotiated = HANDSHAKE_MCP_VERSIONS.includes(asked) ? asked : HANDSHAKE_MCP_VERSIONS.at(-1)!;
      res.setHeader('MCP-Protocol-Version', negotiated);
      return reply({
        protocolVersion: negotiated,
        capabilities,
        serverInfo,
        instructions: ENBOX_MCP_SERVER_INSTRUCTIONS,
      });
    }
    if (method === 'server/discover') {
      return res.json({
        jsonrpc: '2.0',
        id: requestId,
        result: {
          resultType: 'complete',
          supportedVersions: [...SUPPORTED_MCP_VERSIONS],
          capabilities,
          serverInfo,
          instructions: ENBOX_MCP_SERVER_INSTRUCTIONS,
          ttlMs: 3_600_000,
          cacheScope: 'public',
          _meta: {
            'io.modelcontextprotocol/serverInfo': serverInfo,
          },
        },
      });
    }

    const grantedScopes = String(claims.scope || '').split(/\s+/).filter(Boolean);
    if (method === 'ping') return reply({});
    const PRIVATE_LIST_TTL_MS = 120_000;
    if (method === 'tools/list') {
      return reply({
        tools: mcpServer.listTools({ grantedScopes }),
        ...(stateless ? { ttlMs: PRIVATE_LIST_TTL_MS, cacheScope: 'private' } : {}),
      });
    }
    if (method === 'prompts/list') {
      return reply({
        prompts: mcpServer.listPrompts({ grantedScopes }),
        ...(stateless ? { ttlMs: PRIVATE_LIST_TTL_MS, cacheScope: 'private' } : {}),
      });
    }
    if (method === 'prompts/get') {
      try {
        const promptResult = mcpServer.getPrompt(
          String(params.name || ''),
          isRecord(params.arguments) ? params.arguments : undefined,
          { grantedScopes },
        );
        return reply(promptResult);
      } catch (error) {
        if (error instanceof MemoryMcpError && error.code === 'INSUFFICIENT_SCOPE') {
          throw error;
        }
        if (error instanceof MemoryMcpError) {
          const code = error.code === 'UNKNOWN_PROMPT' ? -32602 : -32000;
          return res.json({ jsonrpc: '2.0', id: requestId, error: { code, message: error.message } });
        }
        throw error;
      }
    }
    // MCP Apps save card plus scope-filtered read-only Briand data resources.
    if (method === 'resources/list') {
      return reply({
        resources: mcpServer.listResources({ grantedScopes }),
        ...(stateless ? { ttlMs: PRIVATE_LIST_TTL_MS, cacheScope: 'private' } : {}),
      });
    }
    if (method === 'resources/templates/list') {
      return reply({
        resourceTemplates: [],
        ...(stateless ? { ttlMs: PRIVATE_LIST_TTL_MS, cacheScope: 'private' } : {}),
      });
    }
    if (method === 'resources/read') {
      const requestedUri = String(params.uri || '');
      try {
        const resourceResult = await mcpServer.readResource(requestedUri, {
          expectedGrantGeneration: claims.grant_generation,
          grantedScopes,
        });
        const isPublicUiResource = requestedUri.startsWith('ui://');
        return reply({
          ...resourceResult,
          ...(stateless
            ? {
                ttlMs: isPublicUiResource ? 3_600_000 : 60_000,
                cacheScope: isPublicUiResource ? 'public' : 'private',
              }
            : {}),
        });
      } catch (error) {
        if (error instanceof MemoryMcpError && (error.status === 401 || error.code === 'INSUFFICIENT_SCOPE')) {
          throw error;
        }
        if (error instanceof MemoryMcpError) {
          const code = error.code === 'RESOURCE_NOT_FOUND' ? -32602 : -32000;
          return res.json({
            jsonrpc: '2.0',
            id: requestId,
            error: {
              code,
              message: error.message,
              ...(error.code === 'RESOURCE_NOT_FOUND' && requestedUri ? { data: { uri: requestedUri } } : {}),
            },
          });
        }
        throw error;
      }
    }

    // method === 'tools/call'
    if (typeof params.name !== 'string' || !params.name.trim()) {
      return res.json({
        jsonrpc: '2.0',
        id: requestId,
        error: { code: -32602, message: 'tools/call requires params.name.' },
      });
    }
    const toolName = params.name.trim();
    const toolArgs = isRecord(params.arguments) ? params.arguments : {};

    const deriveDecisionDescriptor = (resObj: Record<string, unknown>): { decisionType: string; decisionRound: string } => {
      if (resObj.status === 'waiting_permission') {
        return { decisionType: 'permission', decisionRound: canonicalJson(resObj.permissionRequest ?? 'renew') };
      }
      if (isRecord(resObj.moduleProposal)) {
        const mp = resObj.moduleProposal;
        return {
          decisionType: 'module_proposal',
          decisionRound: `${String(mp.proposalId ?? '')}:${String(mp.revision ?? '')}:${String(mp.proposalHash ?? '')}:${String(mp.contractHash ?? '')}`,
        };
      }
      if (Array.isArray(resObj.sharingApprovals)) {
        return { decisionType: 'sharing', decisionRound: resObj.sharingApprovals.map(String).join(',') };
      }
      if (typeof resObj.question === 'string') {
        return {
          decisionType: 'clarification',
          decisionRound: `${String(resObj.questionRound ?? 1)}:${createHash('sha256').update(resObj.question).digest('hex').slice(0, 16)}`,
        };
      }
      return { decisionType: 'review', decisionRound: String(resObj.approvalUrl ?? '') };
    };

    const lineage = connectorLineageGeneration(connectorEntry);
    const inputDigest = createHash('sha256').update(canonicalJson(toolArgs)).digest('hex');
    const continuationKey = createHash('sha256')
      .update(
        canonicalJson({
          ownerDid: connectorEntry.ownerDid,
          actorSpiffeId: connectorEntry.spiffeId,
          grantGeneration: lineage,
          toolName,
          inputDigest,
        }),
      )
      .digest('hex');

    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);

    // Plan 05: Resolve inputResponses BEFORE invoking the original tool so approvals
    // never silently re-run side-effecting tools or settle edited proposals / newer questions.
    if (params.inputResponses !== undefined) {
      try {
        const approveResp =
          isRecord(params.inputResponses) && isRecord(params.inputResponses.approve)
            ? params.inputResponses.approve
            : undefined;
        const action = typeof approveResp?.action === 'string' ? approveResp.action : 'accept';
        const stored = registry.staging.getInputContinuation(continuationKey);
        if (
          !stored ||
          stored.ownerDid !== connectorEntry.ownerDid ||
          stored.actorSpiffeId !== connectorEntry.spiffeId ||
          stored.grantGeneration !== lineage
        ) {
          if (action === 'decline' || action === 'cancel') {
            const declined = {
              status: 'declined',
              declinedPrompt: true,
              message: 'Approval prompt closed. Any pending request remains available in Briand Inbox.',
            };
            return reply({
              content: [{ type: 'text', text: declined.message }],
              structuredContent: declined,
            });
          }
          return reply({
            isError: true,
            content: [{ type: 'text', text: 'This approval continuation is no longer active. Check job_status or open the approval link in Briand.' }],
            structuredContent: { error: 'STALE_CONTINUATION', message: 'This approval continuation is no longer active.' },
          });
        }

        if ((stored.status === 'declined' || stored.status === 'cancelled') && stored.outcome) {
          return reply({
            content: [{ type: 'text', text: resultText(stored.outcome, { uiCard: UI_CARD_TOOLS.has(toolName) }) }],
            structuredContent: stored.outcome,
          });
        }

        if (action === 'decline' || action === 'cancel') {
          const live = await mcpServer.callTool(
            'job_status',
            { jobId: stored.jobId, waitSeconds: 0 },
            { expectedGrantGeneration: claims.grant_generation, grantedScopes, signal: controller.signal },
          );
          const declinedOutcome: Record<string, unknown> = {
            ...live,
            declinedPrompt: true,
            message: 'Approval prompt closed. The unsettled request remains visible in Briand Inbox until you approve or cancel it.',
          };
          registry.staging.settleInputContinuation(
            continuationKey,
            action === 'cancel' ? 'cancelled' : 'declined',
            declinedOutcome,
          );
          return reply({
            content: [{ type: 'text', text: resultText(declinedOutcome, { uiCard: UI_CARD_TOOLS.has(toolName) }) }],
            structuredContent: declinedOutcome,
          });
        }

        if (stored.status === 'accepted' && stored.outcome) {
          return reply({
            content: [{ type: 'text', text: resultText(stored.outcome, { uiCard: UI_CARD_TOOLS.has(toolName) }) }],
            structuredContent: stored.outcome,
          });
        }

        const live = await mcpServer.callTool(
          'job_status',
          { jobId: stored.jobId, waitSeconds: 0 },
          { expectedGrantGeneration: claims.grant_generation, grantedScopes, signal: controller.signal },
        );
        const liveStatus = String(live.status ?? '');
        if (liveStatus === 'waiting_permission' || liveStatus === 'waiting_review') {
          const liveDecision = deriveDecisionDescriptor(live);
          const stale =
            liveDecision.decisionType !== stored.decisionType ||
            liveDecision.decisionRound !== stored.decisionRound;
          const pendingOutcome: Record<string, unknown> = stale
            ? {
                ...live,
                staleContinuation: true,
                message: 'The pending request changed before this response arrived. Review the updated request in Briand.',
              }
            : {
                ...live,
                pendingOwnerDecision: true,
              };
          return reply({
            content: [{ type: 'text', text: resultText(pendingOutcome, { uiCard: UI_CARD_TOOLS.has(toolName) }) }],
            structuredContent: pendingOutcome,
          });
        }

        if (['succeeded', 'failed', 'cancelled'].includes(liveStatus)) {
          registry.staging.settleInputContinuation(continuationKey, 'accepted', live);
        }
        return reply({
          content: [{ type: 'text', text: resultText(live, { uiCard: UI_CARD_TOOLS.has(toolName) }) }],
          structuredContent: live,
        });
      } catch (error) {
        if (
          error instanceof MemoryMcpError &&
          error.code === 'INSUFFICIENT_SCOPE' &&
          (connectorEntry.verifiedOrigin === 'https://chatgpt.com' ||
            (registeredClient?.registrationKind === 'cimd' &&
              registeredClient.verifiedOrigin === 'https://chatgpt.com'))
        ) {
          const metaUrl = `${resolveSafeBaseUrl(oauthIssuer, req)}/.well-known/oauth-protected-resource`;
          return reply({
            isError: true,
            content: [{ type: 'text', text: error.message }],
            _meta: {
              'mcp/www_authenticate': [
                formatInsufficientScopeWwwAuthenticate(metaUrl, error.requiredScope, error.message, 'openai'),
              ],
            },
          });
        }
        if (!(error instanceof MemoryMcpError) || error.status === 401 || error.code === 'INSUFFICIENT_SCOPE') {
          throw error;
        }
        return reply({
          isError: true,
          content: [{ type: 'text', text: error.message }],
          structuredContent: { error: error.code ?? 'tool_error', message: error.message },
        });
      } finally {
        res.off('close', onClose);
      }
    }

    let output: Record<string, unknown>;
    try {
      output = await mcpServer.callTool(toolName, toolArgs, {
        expectedGrantGeneration: claims.grant_generation,
        grantedScopes,
        signal: controller.signal,
      });
    } catch (error) {
      // ChatGPT requires a 200 tool result carrying `_meta["mcp/www_authenticate"]` to trigger linking UI.
      if (
        error instanceof MemoryMcpError &&
        error.code === 'INSUFFICIENT_SCOPE' &&
        (connectorEntry.verifiedOrigin === 'https://chatgpt.com' ||
          (registeredClient?.registrationKind === 'cimd' &&
            registeredClient.verifiedOrigin === 'https://chatgpt.com'))
      ) {
        const metaUrl = `${resolveSafeBaseUrl(oauthIssuer, req)}/.well-known/oauth-protected-resource`;
        return reply({
          isError: true,
          content: [{ type: 'text', text: error.message }],
          _meta: {
            'mcp/www_authenticate': [
              formatInsufficientScopeWwwAuthenticate(metaUrl, error.requiredScope, error.message, 'openai'),
            ],
          },
        });
      }
      // Auth (401) and OAuth insufficient_scope (403 Bearer challenge) propagate as HTTP errors for other clients.
      // Unknown tool names return a protocol-level JSON-RPC -32602 error.
      // Wallet decisions, collection access, and field-level validation stay inside tool results.
      if (!(error instanceof MemoryMcpError) || error.status === 401 || error.code === 'INSUFFICIENT_SCOPE') {
        throw error;
      }
      if (error.code === 'UNKNOWN_TOOL') {
        return res.status(stateless ? 400 : 200).json({
          jsonrpc: '2.0',
          id: requestId,
          error: { code: -32602, message: error.message },
        });
      }
      return reply({
        isError: true,
        content: [{ type: 'text', text: error.message }],
        structuredContent: { error: error.code ?? 'tool_error', message: error.message },
      });
    } finally {
      res.off('close', onClose);
    }

    // A client that can open a URL for the user does it now and returns inputResponses;
    // persist continuation correlation so resume reads authoritative state without repeating the tool.
    // Never prompt the owner for operator-only waiting_configuration states.
    const urlElicitation = isRecord(clientCapabilities.elicitation) && isRecord(clientCapabilities.elicitation.url);
    if (
      stateless &&
      urlElicitation &&
      typeof output.approvalUrl === 'string' &&
      typeof output.jobId === 'string' &&
      output.status !== 'waiting_configuration'
    ) {
      const decision = deriveDecisionDescriptor(output);
      registry.staging.saveInputContinuation({
        continuationKey,
        ownerDid: connectorEntry.ownerDid,
        actorSpiffeId: connectorEntry.spiffeId,
        grantGeneration: lineage,
        toolName,
        inputDigest,
        jobId: output.jobId,
        decisionType: decision.decisionType,
        decisionRound: decision.decisionRound,
      });
      return res.json({
        jsonrpc: '2.0',
        id: requestId,
        result: {
          resultType: 'input_required',
          inputRequests: {
            approve: {
              method: 'elicitation/create',
              params: {
                mode: 'url',
                url: output.approvalUrl,
                message: `${typeof output.headline === 'string' ? output.headline + '. ' : ''}${typeof output.message === 'string' ? output.message : 'Approve this request in Briand.'}`,
              },
            },
          },
        },
      });
    }
    const resultMeta = (output as Record<symbol, unknown>)[MCP_RESULT_META];
    return reply({
      content: [{ type: 'text', text: resultText(output, { uiCard: UI_CARD_TOOLS.has(toolName) }) }],
      structuredContent: output,
      ...(resultMeta && typeof resultMeta === 'object' ? { _meta: resultMeta } : {}),
    });
  };

  // Streamable HTTP /mcp endpoints
  const handleMcpOptions = (req: Request, res: Response) => {
    if (!applyMcpCorsAndCheckOrigin(req, res)) {
      return res.status(403).json({
        error: 'invalid_origin',
        error_description: 'Request Origin is not allowed for MCP requests.',
      });
    }
    return res.status(204).end();
  };

  app.options('/mcp', handleMcpOptions);

  app.get('/mcp', (req, res) => {
    if (!applyMcpCorsAndCheckOrigin(req, res)) {
      return res.status(403).json({
        error: 'invalid_origin',
        error_description: 'Request Origin is not allowed for MCP requests.',
      });
    }
    res.setHeader('Allow', 'POST, DELETE, OPTIONS');
    return res.status(405).json({
      error: 'method_not_allowed',
      error_description: 'SSE GET stream is not used; send JSON-RPC requests via POST /mcp.',
    });
  });

  app.delete('/mcp', (req, res) => {
    if (!applyMcpCorsAndCheckOrigin(req, res)) {
      return res.status(403).json({
        error: 'invalid_origin',
        error_description: 'Request Origin is not allowed for MCP requests.',
      });
    }
    return res.status(204).end();
  });

  app.post('/mcp', mcpJsonMiddleware, async (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    try {
      checkMcpRateLimit(`mcp:${req.ip || 'unknown'}`, 600);
      const bearer = extractBearerOnly(req);
      return await dispatchMcpRequest(req, res, bearer, baseUrl);
    } catch (err) {
      return sendMcpErrorResponse(req, res, err, baseUrl);
    }
  });

  app.options('/openapi.json', handleMcpOptions);
  app.get('/openapi.json', (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!applyMcpCorsAndCheckOrigin(req, res)) {
      return res.status(403).json({
        error: 'invalid_origin',
        error_description: 'Request Origin is not allowed for OpenAPI requests.',
      });
    }
    try {
      checkMcpRateLimit(`mcp-openapi-public:${req.ip || 'unknown'}`, 120);
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.json(buildPublicOpenApiSpec(baseUrl, { background: Boolean(options.background) }));
    } catch (err) {
      return sendMcpErrorResponse(req, res, err, baseUrl, 'OpenAPI specification unavailable.');
    }
  });

  // SEP-2127 MCP Server Card at <mcp-url>/server-card (plus .well-known alias)
  const serveServerCard = (req: Request, res: Response) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.json(buildMcpServerCard(baseUrl));
  };
  app.options('/mcp/server-card', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type');
    return res.status(204).end();
  });
  app.get('/mcp/server-card', serveServerCard);
  app.options('/.well-known/mcp/server-card.json', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type');
    return res.status(204).end();
  });
  app.get('/.well-known/mcp/server-card.json', serveServerCard);

  // Canonical Agent Skill (SKILL.md, agentskills.io format)
  app.get('/mcp/skill/SKILL.md', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', 'inline; filename="SKILL.md"');
    return res.send(BRIAND_AGENT_SKILL_MD);
  });

  app.options('/mcp/tools/:toolName', handleMcpOptions);
  app.post('/mcp/tools/:toolName', mcpJsonMiddleware, async (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!applyMcpCorsAndCheckOrigin(req, res)) {
      return res.status(403).json({
        error: 'invalid_origin',
        error_description: 'Request Origin is not allowed for MCP requests.',
      });
    }
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClose);
    try {
      checkMcpRateLimit(`mcp-tool:${req.ip || 'unknown'}`, 600);
      const bearer = extractBearerOnly(req);
      if (!bearer) {
        const resourceMetadataUrl = `${baseUrl}/.well-known/oauth-protected-resource`;
        res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${resourceMetadataUrl}", scope="memory:read"`);
        return res.status(401).json({
          error: 'unauthorized',
          error_description: 'Missing OAuth 2.1 Bearer access token.',
        });
      }
      const toolName = String(req.params.toolName || '').trim();
      if (!(CANONICAL_MCP_TOOL_NAMES as readonly string[]).includes(toolName)) {
        return res.status(404).json({
          error: 'UNKNOWN_TOOL',
          error_description: `Unsupported OpenAPI action "${toolName}".`,
        });
      }
      const { claims, connectorEntry } = await oauthIssuer.verifyAccessToken(bearer, `${baseUrl}/mcp`);
      checkMcpRateLimit(`mcp-conn:${connectorEntry.entryId}`, 120);
      checkMcpRateLimit(`mcp-owner:${connectorEntry.ownerDid}`, 300);
      const mcpServer = await registry.getServerForConnector(
        connectorEntry.ownerDid,
        connectorEntry.entryId,
      );
      const toolArgs =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const output = await mcpServer.callTool(toolName, toolArgs, {
        expectedGrantGeneration: claims.grant_generation,
        grantedScopes: String(claims.scope || '').split(/\s+/).filter(Boolean),
        signal: controller.signal,
      });
      return res.json(output);
    } catch (err) {
      return sendMcpErrorResponse(req, res, err, baseUrl, 'Tool execution failed.');
    } finally {
      res.off('close', onClose);
    }
  });

  // Personal Pre-Authenticated MCP URLs & ChatGPT OpenAPI Action Endpoints (/mcp/c/:connectorToken)
  // Usage is measured per UTC day and per connector entry (never logging token or URL path).

  app.options('/mcp/c/:connectorToken', handleMcpOptions);
  app.options('/mcp/c/:connectorToken/openapi.json', handleMcpOptions);
  app.options('/mcp/c/:connectorToken/tools/:toolName', handleMcpOptions);

  app.get('/mcp/c/:connectorToken', async (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!applyMcpCorsAndCheckOrigin(req, res)) {
      return res.status(403).json({
        error: 'invalid_origin',
        error_description: 'Request Origin is not allowed for MCP requests.',
      });
    }
    let recorded = false;
    try {
      checkMcpRateLimit(`mcp-c-get:${req.ip || 'unknown'}`, 600);
      const token = String(req.params.connectorToken || '').trim();
      const verified = await oauthIssuer.verifyAccessToken(token, `${baseUrl}/mcp`);
      recordLegacyHit(verified.connectorEntry, 'mcp');
      recorded = true;
      res.setHeader('Allow', 'POST, DELETE, OPTIONS');
      return res.status(405).json({
        error: 'method_not_allowed',
        error_description: 'SSE GET stream is not used; send JSON-RPC requests via POST.',
      });
    } catch (err) {
      if (!recorded) recordLegacyHit(undefined, 'mcp');
      return sendMcpErrorResponse(req, res, err, baseUrl, 'Invalid or revoked connector URL.');
    }
  });

  app.delete('/mcp/c/:connectorToken', async (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!applyMcpCorsAndCheckOrigin(req, res)) {
      return res.status(403).json({
        error: 'invalid_origin',
        error_description: 'Request Origin is not allowed for MCP requests.',
      });
    }
    try {
      const token = String(req.params.connectorToken || '').trim();
      const verified = token ? await oauthIssuer.verifyAccessToken(token, `${baseUrl}/mcp`) : undefined;
      recordLegacyHit(verified?.connectorEntry, 'mcp');
    } catch {
      recordLegacyHit(undefined, 'mcp');
    }
    return res.status(204).end();
  });

  app.post('/mcp/c/:connectorToken', mcpJsonMiddleware, async (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    let recorded = false;
    try {
      checkMcpRateLimit(`mcp-c:${req.ip || 'unknown'}`, 600);
      const token = String(req.params.connectorToken || '').trim();
      return await dispatchMcpRequest(req, res, token, baseUrl, {
        onVerified: entry => {
          recordLegacyHit(entry, 'mcp');
          recorded = true;
        },
      });
    } catch (err) {
      if (!recorded) recordLegacyHit(undefined, 'mcp');
      return sendMcpErrorResponse(req, res, err, baseUrl);
    }
  });

  app.get('/mcp/c/:connectorToken/openapi.json', async (req, res) => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!applyMcpCorsAndCheckOrigin(req, res)) {
      return res.status(403).json({
        error: 'invalid_origin',
        error_description: 'Request Origin is not allowed for MCP requests.',
      });
    }
    let recorded = false;
    try {
      checkMcpRateLimit(`mcp-openapi:${req.ip || 'unknown'}`, 60);
      const token = String(req.params.connectorToken || '').trim();
      const { claims, connectorEntry } = await oauthIssuer.verifyAccessToken(token, `${baseUrl}/mcp`);
      recordLegacyHit(connectorEntry, 'openapi');
      recorded = true;
      const grantedScopes = String(claims.scope || '').split(/\s+/).filter(Boolean);
      return res.json(buildOpenApiSpecForConnector(baseUrl, token, connectorEntry, {
        grantedScopes,
        background: Boolean(options.background),
      }));
    } catch (err) {
      if (!recorded) recordLegacyHit(undefined, 'openapi');
      return sendMcpErrorResponse(req, res, err, baseUrl, 'Invalid or revoked connector OpenAPI URL.');
    }
  });

  const servePublicClaudeDesktopBundle = (req: Request, res: Response, ext: 'dxt' | 'mcpb') => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!applyMcpCorsAndCheckOrigin(req, res)) {
      return res.status(403).json({
        error: 'invalid_origin',
        error_description: 'Request Origin is not allowed for MCP requests.',
      });
    }
    checkMcpRateLimit(`mcp-bundle:${req.ip || 'unknown'}`, 30);
    const visibleTools = listVisibleMcpTools({
      background: Boolean(options.background),
    });
    const zipBuf = buildClaudeDesktopBundleZip(baseUrl, ext, visibleTools);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="briand.${ext}"`);
    res.setHeader('Content-Length', String(zipBuf.length));
    return res.status(200).send(zipBuf);
  };

  app.get('/mcp/briand.mcpb', (req, res) => servePublicClaudeDesktopBundle(req, res, 'mcpb'));
  app.get('/mcp/briand.dxt', (req, res) => servePublicClaudeDesktopBundle(req, res, 'dxt'));

  const serveClaudeDesktopBundle = async (req: Request, res: Response, ext: 'dxt' | 'mcpb') => {
    const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
    if (!applyMcpCorsAndCheckOrigin(req, res)) {
      return res.status(403).json({
        error: 'invalid_origin',
        error_description: 'Request Origin is not allowed for MCP requests.',
      });
    }
    let recorded = false;
    try {
      checkMcpRateLimit(`mcp-bundle:${req.ip || 'unknown'}`, 30);
      const token = String(req.params.connectorToken || '').trim();
      const { claims, connectorEntry } = await oauthIssuer.verifyAccessToken(token, `${baseUrl}/mcp`);
      recordLegacyHit(connectorEntry, 'bundle');
      recorded = true;
      const grantedScopes = String(claims.scope || '').split(/\s+/).filter(Boolean);
      const visibleTools = listVisibleMcpTools({
        grantedScopes,
        background: Boolean(options.background),
      });
      // Never embed personal bearer tokens inside downloaded desktop archives.
      const zipBuf = buildClaudeDesktopBundleZip(baseUrl, ext, visibleTools);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="briand.${ext}"`);
      res.setHeader('Content-Length', String(zipBuf.length));
      return res.status(200).send(zipBuf);
    } catch (err) {
      if (!recorded) recordLegacyHit(undefined, 'bundle');
      return sendMcpErrorResponse(req, res, err, baseUrl, 'Invalid or revoked connector bundle URL.');
    }
  };

  app.get('/mcp/c/:connectorToken/briand.dxt', (req, res) =>
    void serveClaudeDesktopBundle(req, res, 'dxt'),
  );
  app.get('/mcp/c/:connectorToken/briand.mcpb', (req, res) =>
    void serveClaudeDesktopBundle(req, res, 'mcpb'),
  );
  app.get('/mcp/c/:connectorToken/enbox.dxt', (req, res) =>
    void serveClaudeDesktopBundle(req, res, 'dxt'),
  );
  app.get('/mcp/c/:connectorToken/enbox.mcpb', (req, res) =>
    void serveClaudeDesktopBundle(req, res, 'mcpb'),
  );

  app.post(
    '/mcp/c/:connectorToken/tools/:toolName',
    mcpJsonMiddleware,
    async (req, res) => {
      const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
      if (!applyMcpCorsAndCheckOrigin(req, res)) {
        return res.status(403).json({
          error: 'invalid_origin',
          error_description: 'Request Origin is not allowed for MCP requests.',
        });
      }
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on('close', onClose);
      let recorded = false;
      try {
        checkMcpRateLimit(`mcp-tool:${req.ip || 'unknown'}`, 600);
        const token = String(req.params.connectorToken || '').trim();
        const toolName = String(req.params.toolName || '').trim();
        const { claims, connectorEntry } = await oauthIssuer.verifyAccessToken(
          token,
          `${baseUrl}/mcp`,
        );
        recordLegacyHit(connectorEntry, 'tool');
        recorded = true;
        checkMcpRateLimit(`mcp-conn:${connectorEntry.entryId}`, 120);
        checkMcpRateLimit(`mcp-owner:${connectorEntry.ownerDid}`, 300);
        const mcpServer = await registry.getServerForConnector(
          connectorEntry.ownerDid,
          connectorEntry.entryId,
        );
        const toolArgs =
          req.body && typeof req.body === 'object' && !Array.isArray(req.body)
            ? (req.body as Record<string, unknown>)
            : {};
        const output = await mcpServer.callTool(toolName, toolArgs, {
          expectedGrantGeneration: claims.grant_generation,
          grantedScopes: String(claims.scope || '').split(/\s+/).filter(Boolean),
          signal: controller.signal,
        });
        return res.json(output);
      } catch (err) {
        if (!recorded) recordLegacyHit(undefined, 'tool');
        return sendMcpErrorResponse(req, res, err, baseUrl, 'Tool execution failed.');
      } finally {
        res.off('close', onClose);
      }
    },
  );

  // Browser-authenticated Connected Tools management endpoints
  const connectorApiRouter = express.Router();
  const requireBrowserAccount = (req: Request): string => {
    const owner = auth.account(req);
    if (!owner) {
      throw new TurnError(401, 'Verify this browser’s account before managing connected tools.');
    }
    return owner;
  };

  connectorApiRouter.get('/', async (req, res, next) => {
    try {
      const ownerDid =
        req.query.connections === '1'
          ? await auth.requireManagement(req, { fresh: true })
          : requireBrowserAccount(req);
      const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
      const connectors = oauthIssuer.connectController.listConnectorsForOwner(ownerDid);
      const publicSetup = buildPublicOAuthSetupBundle(baseUrl);
      // Credential-free OAuth setup bundle: never mint bearer tokens during listing or UI refresh.
      const connections: Record<string, ConnectorConnectionBundle> = {};
      const impacts: Record<string, ConnectorReplacementImpact> = {};
      const ownerApps = options.background
        ? await options.background.apps(ownerDid).then(r => r.apps).catch(() => [])
        : [];
      for (const conn of connectors) {
        if (!conn.revokedAt) {
          connections[conn.clientId] = publicSetup;
          const lineage = connectorLineageGeneration(conn);
          const pendingJobs = options.background
            ? options.background.coordinator.jobs.actorJobs(ownerDid, conn.spiffeId, lineage).length
            : 0;
          const ownedApps = options.background
            ? ownerApps.filter(app =>
                options.background!.connectorOwnsApp(
                  ownerDid,
                  { channel: 'mcp', actorId: conn.spiffeId, grantGeneration: conn.grantGeneration, lineageGeneration: lineage },
                  app,
                ),
              ).length
            : 0;
          const collections = Object.keys(conn.moduleAccess ?? {});
          impacts[conn.clientId] = {
            grantGeneration: conn.grantGeneration,
            pendingJobs,
            ownedApps,
            collectionCount: collections.length,
            collections,
          };
        }
      }
      const serverProposals = registry.staging.listProposalsForOwner(ownerDid, {
        status: 'pending',
      });
      const preparedDrafts = registry.staging.listDraftsForOwner(ownerDid, {
        status: 'pending',
      });
      res.json({
        connectors,
        setup: publicSetup,
        connections,
        impacts,
        unreviewedProposals: serverProposals.map(p => p.memory),
        serverProposals,
        preparedDrafts,
        backgroundSync: Boolean(options.background),
      });
    } catch (err) {
      next(err);
    }
  });

  connectorApiRouter.post('/enroll', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
      const body = (req.body || {}) as Record<string, unknown>;
      const requestedProtocols = Array.isArray(body.allowedProtocols)
        ? body.allowedProtocols.map(String)
        : [ASSISTANT_PROTOCOL_URI];
      const forbidden = requestedProtocols.find(
        uri => isReservedModule(uri) && uri !== ASSISTANT_PROTOCOL_URI && uri !== DATA_PROTOCOL_URI,
      );
      if (forbidden) {
        throw new TurnError(400, 'Forbidden reserved module in allowedProtocols.');
      }
      const grantedScopes =
        parseScopeListInput(body.grantedScopes ?? body.approvedScopes ?? body.approved_scopes) ??
        [...MINIMAL_INITIAL_OAUTH_SCOPES];
      // Never pass caller-supplied verifiedOrigin; connectController enforces CIMD-only verifiedOrigin.
      const entry = await oauthIssuer.connectController.upsertConnectorEntry({
        ownerDid,
        clientId: String(body.clientId || 'claude-code'),
        displayName: String(body.displayName || body.clientId || 'Claude Code'),
        mode: 'replace',
        allowedProtocols: requestedProtocols,
        allowedMemoryScopes: Array.isArray(body.allowedMemoryScopes)
          ? (body.allowedMemoryScopes.map(String) as ConnectorMemoryScope[])
          : [...DEFAULT_CONNECTOR_MEMORY_SCOPES],
        grantedScopes,
        delegatedGrant:
          body.delegatedGrant && typeof body.delegatedGrant === 'object'
            ? (body.delegatedGrant as Record<string, unknown>)
            : { scope: 'connector-delegated' },
      });
      const connection = buildPublicOAuthSetupBundle(baseUrl);
      res.status(201).json({ connector: entry, connection, setup: connection });
    } catch (err) {
      if (err instanceof OAuthEnrollmentError) {
        return next(new TurnError(err.status, err.message));
      }
      next(err);
    }
  });

  connectorApiRouter.post('/:entryId/token', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
      const entryId = String(req.params.entryId || '').trim();
      const entry = oauthIssuer.connectController.getConnectorById(entryId);
      if (!entry || entry.ownerDid !== ownerDid || entry.revokedAt) {
        throw new TurnError(404, 'Active connector registration entry not found.');
      }
      const connection = buildPublicOAuthSetupBundle(baseUrl);
      res.json({ connector: entry, connection, setup: connection });
    } catch (err) {
      next(err);
    }
  });

  connectorApiRouter.post('/enroll/start', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const body = (req.body || {}) as Record<string, unknown>;
      const clientId = String(body.clientId || 'claude-code').trim();
      const displayName = String(body.displayName || clientId).trim().slice(0, 120);
      const requestedProtocols = Array.isArray(body.allowedProtocols)
        ? body.allowedProtocols.map(String)
        : [];
      const allowedMemoryScopes = Array.isArray(body.allowedMemoryScopes)
        ? (body.allowedMemoryScopes.map(String) as ConnectorMemoryScope[])
        : [...DEFAULT_CONNECTOR_MEMORY_SCOPES];

      const approvedScopes =
        parseScopeListInput(body.grantedScopes ?? body.approvedScopes ?? body.approved_scopes) ??
        [...MINIMAL_INITIAL_OAUTH_SCOPES];

      const created = await oauthIssuer.walletTransactions.beginConnectTransaction({
        mode: 'delegate-read',
        appName: displayName,
        scopeProtocols: requestedProtocols,
        expectedOwnerDid: ownerDid,
        transportBaseUrl: resolveSafeBaseUrl(oauthIssuer, req),
        connectorMeta: {
          clientId,
          displayName,
          allowedMemoryScopes,
          allowedProtocols: requestedProtocols,
          approvedScopes,
        },
      });

      res.status(201).json({
        transactionId: created.transactionId,
        walletUri: created.connectUri,
        requestUri: created.authorizeUrl,
        expiresAt: new Date(created.expiresAt).toISOString(),
      });
    } catch (err) {
      if (err instanceof WalletConnectError) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      next(err);
    }
  });

  connectorApiRouter.get('/enroll/:transactionId/status', (req, res, next) => {
    try {
      const ownerDid = requireBrowserAccount(req);
      const txId = String(req.params.transactionId || '').trim();
      const status = oauthIssuer.walletTransactions.getTransactionStatus(txId);
      if (status.expectedOwnerDid !== ownerDid) {
        return res.status(404).json({ error: 'Wallet transaction not found.', code: 'transaction-not-found' });
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        transactionId: status.transactionId,
        status: status.status,
        hasWalletResponse: status.hasWalletResponse,
        verificationSymbols: status.verificationSymbols ?? null,
        expiresAt: new Date(status.expiresAt).toISOString(),
      });
    } catch (err) {
      if (err instanceof WalletConnectError) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      next(err);
    }
  });

  connectorApiRouter.post('/enroll/verify', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
      const body = (req.body || {}) as Record<string, unknown>;
      const transactionId = String(body.transactionId || '').trim();

      const claimed = await oauthIssuer.walletTransactions.verifyAndClaim({
        transactionId,
      });
      if (claimed.session.ownerDid !== ownerDid) {
        throw new TurnError(403, 'Wallet approval DID does not match the connected browser account.');
      }
      const completed = oauthIssuer.walletTransactions.completeClaimedTransaction({
        transactionId,
        claimToken: claimed.claimToken,
      });

      const meta = completed.connectorMeta;
      const clientId = meta?.clientId || 'claude-code';
      const displayName = meta?.displayName || clientId;
      const session = completed.session;
      const nowIso = new Date().toISOString();

      const connector = await oauthIssuer.connectController.upsertConnectorEntry({
        ownerDid,
        clientId,
        displayName,
        mode: 'replace',
        allowedProtocols:
          session.scopeProtocols.length > 0 ? session.scopeProtocols : [ASSISTANT_PROTOCOL_URI],
        allowedMemoryScopes: meta?.allowedMemoryScopes ?? [...DEFAULT_CONNECTOR_MEMORY_SCOPES],
        grantedScopes: meta?.approvedScopes ?? [...MINIMAL_INITIAL_OAUTH_SCOPES],
        delegatedGrant: {
          protocol: ASSISTANT_PROTOCOL_URI,
          scope: 'wallet-connect-delegated',
        },
        providerDid: session.providerDid,
        delegatePortableDid: session.delegatePortableDid,
        delegateGrants: session.delegateGrants,
        sessionRevocations: session.sessionRevocations,
        dwnEndpoints: session.dwnEndpoints,
        scopeProtocols: session.scopeProtocols,
        delegatedSession: {
          ownerDid: session.ownerDid,
          providerDid: session.providerDid,
          delegatePortableDid: session.delegatePortableDid,
          delegateGrants: session.delegateGrants,
          sessionRevocations: session.sessionRevocations,
          dwnEndpoints: session.dwnEndpoints,
          scopeProtocols: session.scopeProtocols,
          createdAt: nowIso,
        },
      });

      const connection = buildPublicOAuthSetupBundle(baseUrl);
      res.json({ connector, connection, setup: connection });
    } catch (err) {
      if (err instanceof WalletConnectError) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      next(err);
    }
  });

  connectorApiRouter.post('/proposals/:proposalId/verdict', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const proposalId = String(req.params.proposalId || '');
      const body = (req.body || {}) as Record<string, unknown>;
      const verdict = body.verdict === 'confirmed' || body.verdict === 'dismissed' ? body.verdict : undefined;
      if (!verdict) {
        throw new TurnError(400, 'verdict must be "confirmed" or "dismissed".');
      }
      const committedRecordId =
        typeof body.committedRecordId === 'string' && body.committedRecordId.trim()
          ? body.committedRecordId.trim()
          : undefined;
      const updated = registry.staging.applyProposalVerdict({
        ownerDid,
        proposalId,
        verdict,
        committedRecordId,
      });
      if (!updated) {
        throw new TurnError(404, 'Staged memory proposal not found.');
      }
      res.json({ proposal: updated });
    } catch (err) {
      next(err);
    }
  });

  connectorApiRouter.post('/drafts/:draftId/verdict', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const draftId = String(req.params.draftId || '');
      const body = (req.body || {}) as Record<string, unknown>;
      const verdict = body.verdict === 'confirmed' || body.verdict === 'dismissed' ? body.verdict : undefined;
      if (!verdict) {
        throw new TurnError(400, 'verdict must be "confirmed" or "dismissed".');
      }
      const committedRecordId =
        typeof body.committedRecordId === 'string' && body.committedRecordId.trim()
          ? body.committedRecordId.trim()
          : undefined;
      const updated = registry.staging.applyDraftVerdict({
        ownerDid,
        draftId,
        verdict,
        committedRecordId,
      });
      if (!updated) {
        throw new TurnError(404, 'Prepared draft not found.');
      }
      res.json({ draft: updated });
    } catch (err) {
      next(err);
    }
  });

  connectorApiRouter.post('/:entryId/modules/grant', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const entryId = String(req.params.entryId || '').trim();
      const body = (req.body || {}) as Record<string, unknown>;
      const moduleUri = typeof body.module === 'string' ? body.module.trim() : '';
      if (!moduleUri || moduleUri.length > 1024 || !moduleUri.startsWith('https://') || isReservedModule(moduleUri)) {
        throw new TurnError(400, 'Choose a personal data collection to grant.');
      }
      const rawAccess = body.access === undefined ? 'read' : body.access;
      if (rawAccess !== 'read' && rawAccess !== 'write') {
        throw new TurnError(400, 'Choose read or write access.');
      }
      const access = rawAccess;
      const entry = oauthIssuer.connectController.getConnectorById(entryId);
      if (!entry || entry.ownerDid !== ownerDid || entry.revokedAt) {
        throw new TurnError(404, 'Active connector registration entry not found.');
      }
      if (entry.grantedScopes !== undefined) {
        if (access === 'write' && !entry.grantedScopes.includes('module:prepare')) {
          throw new TurnError(400, 'This connection cannot save to collections yet. Reconnect it with “Prepare saves for your approval” enabled.');
        }
        if (
          access === 'read' &&
          !entry.grantedScopes.includes('module:read') &&
          !entry.grantedScopes.includes('module:prepare')
        ) {
          throw new TurnError(400, 'This connection does not have collection read permission yet. Reconnect it with “Read approved collections” enabled.');
        }
      }
      if (options.background) {
        let ready = false;
        try {
          const check = await options.background.data(ownerDid, { operation: 'check-access', module: moduleUri, access });
          ready = Boolean(check.ready);
        } catch (err) {
          const problem = err as { status?: unknown; code?: string };
          if (
            problem.status === 401 ||
            problem.status === 403 ||
            ['NO_DELEGATED_SESSION', 'REVOKED', 'BACKGROUND_PERMISSION_REQUIRED'].includes(problem.code ?? '')
          ) {
            throw new TurnError(403, 'Wallet access is still required for this collection.');
          }
          throw err;
        }
        if (!ready) {
          throw new TurnError(403, 'Wallet access is still required for this collection.');
        }
      }
      oauthIssuer.connectController.approveConnectorModules(
        ownerDid,
        entry.spiffeId,
        connectorLineageGeneration(entry),
        [moduleUri],
        access,
      );
      const updated = oauthIssuer.connectController.getConnectorById(entryId);
      res.json({ connector: updated });
    } catch (err) {
      next(err);
    }
  });

  connectorApiRouter.post('/:entryId/modules/revoke', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const entryId = String(req.params.entryId || '').trim();
      const body = (req.body || {}) as Record<string, unknown>;
      const moduleUri = typeof body.module === 'string' ? body.module.trim() : '';
      if (!moduleUri || moduleUri.length > 1024) {
        throw new TurnError(400, 'Provide the module URI to revoke.');
      }
      const updated = oauthIssuer.connectController.revokeConnectorModule(ownerDid, entryId, moduleUri);
      if (!updated) {
        throw new TurnError(404, 'Active connector registration entry not found.');
      }
      res.json({ connector: updated });
    } catch (err) {
      next(err);
    }
  });

  connectorApiRouter.post('/:entryId/revoke', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const entryId = String(req.params.entryId || '');
      const revoked = oauthIssuer.revokeConnector(ownerDid, entryId);
      if (!revoked) {
        throw new TurnError(404, 'Connector registration entry not found.');
      }
      res.json({ connector: revoked });
    } catch (err) {
      next(err);
    }
  });

  app.use('/api/connectors', connectorApiRouter);

  return registry;
}
