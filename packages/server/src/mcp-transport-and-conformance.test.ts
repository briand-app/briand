import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { BRIAND_AGENT_SKILL_MD } from '@briand/shared/briand-skill';
import type { ConnectorMemoryScope } from '@briand/shared/capability-contract';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { syntheticAccountProof } from '@briand/shared/synthetic-account';
import { WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { DwnPermissionGrant } from '@enbox/agent';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { extractWidgetScript } from './mcp/mcp-app-shell.js';
import { resultText } from './mcp/presentation.js';
import { MemoryMcpServer, SAVE_CARD_URI } from './mcp/server/index.js';
import { until } from './test-support/background-workspace-harness.js';
import { mintBrowserToken } from './test-support/http-test-harness.js';
import { InMemoryMcpStore } from './test-support/in-memory-mcp-store.js';
import {
  DEFAULT_TEST_ORIGIN,
  exchangeOAuthToken,
  issueTestAccessToken,
  registerTestDcrClient,
  signInOwnerManagement,
  startAuthorizeTx,
  startMcpHttpTestServer,
} from './test-support/mcp-http-harness.js';
import { computeS256CodeChallenge, OAUTH_SUPPORTED_SCOPES } from './wallet-oauth/oidc-issuer.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const BILLS_URI = PROTOCOL_CATALOG.find(b => b.id === 'bills')!.definition.module;
const TASKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'tasks')!.definition.module;
const EVENTS_BUNDLE = PROTOCOL_CATALOG.find(b => b.id === 'events')!;
const EVENTS_URI = EVENTS_BUNDLE.definition.module;
const STOCKS_URI = PROTOCOL_CATALOG.find(b => b.id === 'stock-watchlists')!.definition.module;

test('Streamable HTTP JSON-RPC 2.0 /mcp: protocol versions, CORS, prompts/resources, ChatGPT www_authenticate, consent hardening, Server Card, SKILL.md & retired legacy routes', async () => {
  const srv = await startMcpHttpTestServer({
    lookupImpl: async () => [{ address: '104.18.32.47', family: 4 }],
    fetchImpl: (async (url: string | URL | Request) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (href === 'https://chatgpt.com/connector_platform_toolbox_client') {
        return new Response(
          JSON.stringify({
            client_id: href,
            client_name: 'ChatGPT',
            redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch,
  });

  try {
    // 1. Unauthenticated 401 advertises minimal scope="memory:read" + resource_metadata; invalid token emits error="invalid_token"
    const unauthRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(unauthRes.status, 401);
    const unauthWww = unauthRes.headers.get('www-authenticate') ?? '';
    assert.match(unauthWww, /scope="memory:read"/);
    assert.match(
      unauthWww,
      /Bearer .*resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/,
    );

    const badTok = await srv.rpc('not-a-valid-jwt', 'ping', {}, { id: 1 });
    assert.equal(badTok.status, 401);
    assert.match(badTok.headers.get('www-authenticate') ?? '', /Bearer error="invalid_token", resource_metadata=/);

    // 2. OAuth discovery omits offline_access from scopes_supported while /oauth/authorize still accepts it
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server']) {
      const meta = (await (await fetch(`${srv.baseUrl}${path}`)).json()) as { scopes_supported: string[] };
      assert.equal(meta.scopes_supported.includes('offline_access'), false, `${path} omits offline_access`);
    }

    // Consent screen displays redirect host, Unverified app badge (no misleading "Secure OAuth sign-in"), and loopback warning
    const spoofClientId = await registerTestDcrClient(srv.baseUrl, 'Claude', 'https://evil.example/callback');
    const spoofTx = await startAuthorizeTx(srv.baseUrl, {
      clientId: spoofClientId,
      redirectUri: 'https://evil.example/callback',
      scope: 'memory:read offline_access',
    });
    assert.match(spoofTx.html, /evil\.example/);
    assert.match(spoofTx.html, /Unverified app/i);
    assert.doesNotMatch(spoofTx.html, /Secure OAuth sign-in/i);

    const loopbackClientId = await registerTestDcrClient(
      srv.baseUrl,
      'Claude Desktop',
      'http://127.0.0.1:4321/callback',
    );
    const loopbackTx = await startAuthorizeTx(srv.baseUrl, {
      clientId: loopbackClientId,
      redirectUri: 'http://127.0.0.1:4321/callback',
      scope: 'memory:read',
    });
    assert.match(loopbackTx.html, /loopback|local app/i);

    // 3. Enroll browser session + connectors for JSON-RPC, scope, prompts/resources, and ChatGPT checks
    const sess = await mintBrowserToken(srv.baseUrl);
    const full = await srv.enrollConnector({
      ownerDid: sess.ownerDid,
      clientId: 'chatgpt',
      displayName: 'ChatGPT',
      grantedScopes: ['memory:read', 'memory:propose', 'module:read', 'module:prepare', 'offline_access'],
    });
    const restrictedTok = await issueTestAccessToken(srv.issuer, {
      entry: full.entry,
      resource: `${srv.baseUrl}/mcp`,
      scope: 'memory:read module:read',
    });

    // Handshake across all 4 supported protocol revisions preserving id: 0
    for (const version of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) {
      const init = await srv.rpc<{
        id: number;
        result: {
          protocolVersion: string;
          serverInfo?: { icons?: Array<{ src: string; mimeType: string }> };
          capabilities?: Record<string, unknown>;
        };
      }>(full.access_token, 'initialize', { protocolVersion: version }, { id: 0 });
      assert.equal(init.status, 200);
      assert.equal(init.body.id, 0);
      assert.equal(init.body.result.protocolVersion, version);
      if (version === '2025-11-25') {
        assert.equal(init.body.result.serverInfo?.icons?.[0]?.mimeType, 'image/svg+xml');
        assert.ok(init.body.result.serverInfo?.icons?.[0]?.src.endsWith('/favicon.svg'));
        assert.ok(init.body.result.capabilities?.prompts);
        assert.ok(
          (init.body.result.capabilities?.extensions as Record<string, unknown>)?.['io.modelcontextprotocol/ui'],
        );
      }
    }

    // Notifications, ping, tools/list, and NO_DELEGATED_SESSION
    assert.equal((await srv.rpc(full.access_token, 'notifications/initialized', {}, { id: null })).status, 202);
    assert.equal(
      (
        await srv.rpc(
          full.access_token,
          'notifications/cancelled',
          { requestId: 99 },
          { id: null, headers: { 'MCP-Protocol-Version': '2025-11-25' } },
        )
      ).status,
      202,
    );
    const notifWithId = await srv.rpc(
      full.access_token,
      'notifications/initialized',
      { name: 'memory_recall', arguments: { query: 'should-not-run' } },
      { id: 777 },
    );
    assert.equal(notifWithId.body.id, 777);
    assert.equal(notifWithId.body.result, undefined);
    assert.equal(notifWithId.body.error?.code, -32601);

    const ping = await srv.rpc(full.access_token, 'ping', {}, { id: 2 });
    assert.equal(ping.status, 200);
    assert.deepEqual(ping.body.result, {});

    const list = await srv.rpc<{ result: { tools: Array<{ name: string }> } }>(
      full.access_token,
      'tools/list',
      {},
      { id: 3 },
    );
    assert.ok(list.body.result.tools.some(t => t.name === 'memory_recall'));
    assert.ok(list.body.result.tools.some(t => t.name === 'record_prepare'));
    assert.equal(
      list.body.result.tools.some(t => t.name === 'memory_status'),
      false,
    );

    const noSessionRecall = await srv.callTool(full.access_token, 'memory_recall', { query: 'preferences' }, { id: 4 });
    assert.equal(noSessionRecall.body.result?.isError, true);
    assert.equal(noSessionRecall.body.result?.structuredContent?.error, 'NO_DELEGATED_SESSION');

    // Unknown/retired RPC methods -> -32601 preserving id: 0; legacy non-RPC body -> 400; key-only memory_propose -> INVALID_ARGUMENTS
    for (const method of ['tools/evil', 'server/discover', 'skills/list', 'tasks/get']) {
      const unknownRes = await fetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${full.access_token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 0, method, tool: 'memory_recall' }),
      });
      const body = (await unknownRes.json()) as { id: number; error: { code: number } };
      assert.equal(body.id, 0);
      assert.equal(body.error.code, -32601);
    }
    const nonRpcRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${full.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'memory_propose', arguments: { idempotencyKey: 'k-only' } }),
    });
    assert.equal(nonRpcRes.status, 400);
    assert.equal(((await nonRpcRes.json()) as { error: string }).error, 'invalid_request');
    const keyOnlyRpc = await srv.callTool(full.access_token, 'memory_propose', { idempotencyKey: 'k-only' }, { id: 5 });
    assert.equal(keyOnlyRpc.body.result?.isError, true);
    assert.equal(keyOnlyRpc.body.result?.structuredContent?.error, 'INVALID_ARGUMENTS');

    // Unsupported MCP-Protocol-Version (including dropped 2026-07-28) -> HTTP 400 -32022
    for (const requested of ['2099-01-01', '2026-07-28']) {
      const badVer = await srv.rpc<{
        id: number;
        error: { code: number; data: { requested: string; supported: string[] } };
      }>(full.access_token, 'ping', {}, { id: 9, headers: { 'MCP-Protocol-Version': requested } });
      assert.equal(badVer.status, 400);
      assert.equal(badVer.body.id, 9);
      assert.equal(badVer.body.error.code, -32022);
      assert.equal(badVer.body.error.data.requested, requested);
      assert.ok(badVer.body.error.data.supported.includes('2025-11-25'));
      assert.equal(badVer.body.error.data.supported.includes('2026-07-28'), false);
    }

    // CORS preflight allow trusted host & reject untrusted origin
    const preflightOk = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://claude.ai' },
    });
    assert.equal(preflightOk.status, 204);
    assert.equal(preflightOk.headers.get('access-control-allow-origin'), 'https://claude.ai');
    assert.match(preflightOk.headers.get('access-control-allow-headers') ?? '', /MCP-Protocol-Version/);
    assert.match(preflightOk.headers.get('access-control-expose-headers') ?? '', /WWW-Authenticate/);
    assert.match(preflightOk.headers.get('access-control-expose-headers') ?? '', /Retry-After/);

    const preflightEvil = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(preflightEvil.status, 403);
    assert.equal(preflightEvil.headers.get('access-control-allow-origin'), null);

    // Prompts & Resources scope filtering + 2025-11-25 _meta/headers + save-card-v2 vs retired v1
    const promptsList = await srv.rpc(restrictedTok.access_token, 'prompts/list');
    assert.deepEqual(
      ((promptsList.body.result?.prompts as Array<{ name: string }>) ?? []).map(p => p.name),
      ['recall-context'],
    );
    const promptGet = await srv.rpc(restrictedTok.access_token, 'prompts/get', {
      name: 'recall-context',
      arguments: { topic: 'travel' },
    });
    assert.match(
      (promptGet.body.result?.messages as Array<{ content: { text: string } }>)?.[0]?.content?.text ?? '',
      /memory_recall.*travel/,
    );
    const forbiddenPrompt = await srv.rpc(restrictedTok.access_token, 'prompts/get', { name: 'build-app' });
    assert.equal(forbiddenPrompt.status, 403);
    assert.match(
      forbiddenPrompt.headers.get('www-authenticate') ?? '',
      /Bearer error="insufficient_scope", scope="apps:manage"/,
    );

    const resList = await srv.rpc(restrictedTok.access_token, 'resources/list');
    const resUris = ((resList.body.result?.resources as Array<{ uri: string }>) ?? []).map(r => r.uri);
    assert.ok(resUris.includes(SAVE_CARD_URI));
    assert.ok(resUris.includes('briand://memories/profile'));
    assert.ok(resUris.includes('briand://collections'));
    assert.equal(resUris.includes('briand://apps'), false);

    const colRead = await srv.rpc(
      restrictedTok.access_token,
      'resources/read',
      {
        uri: 'briand://collections',
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2025-11-25',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
      {
        headers: {
          'MCP-Protocol-Version': '2025-11-25',
          'Mcp-Method': 'resources/read',
          'Mcp-Name': 'briand://collections',
        },
      },
    );
    assert.equal(colRead.status, 200);
    const colJson = JSON.parse((colRead.body.result?.contents as Array<{ text: string }>)[0]?.text ?? '{}');
    assert.equal(colJson.authority, 'data-only');
    assert.ok(colJson.categories && Object.keys(colJson.categories).length > 0);

    const cardRead = await srv.rpc(full.access_token, 'resources/read', { uri: SAVE_CARD_URI });
    const cardContent = (
      cardRead.body.result?.contents as Array<{ text: string; _meta?: { ui?: { csp?: { connectDomains: string[] } } } }>
    )[0]!;
    assert.doesNotThrow(() => new Function(extractWidgetScript(cardContent.text)));
    assert.deepEqual(cardContent._meta?.ui?.csp?.connectDomains, []);
    const legacyCardRead = await srv.rpc(full.access_token, 'resources/read', { uri: 'ui://briand/save-card-v1.html' });
    assert.equal(legacyCardRead.body.error?.code, -32602);

    // Standard client HTTP 403 across all 5 scope-gated tools + JSON-RPC batch rejection (-32600) vs ChatGPT CIMD HTTP 200 mcp/www_authenticate
    const stdMemOnly = await srv.enrollConnector({
      ownerDid: sess.ownerDid,
      clientId: 'std-min-client',
      displayName: 'Cursor',
      grantedScopes: ['memory:read'],
      scope: 'memory:read',
    });
    for (const [toolName, args, expectedScope] of [
      ['memory_propose', {}, 'memory:propose'],
      ['session_search', {}, 'session:read'],
      [
        'record_prepare',
        { items: [{ protocol: BILLS_URI, data: { payee: 'X' } }], idempotencyKey: 'k1' },
        'module:prepare',
      ],
      ['app_build', {}, 'apps:manage'],
      ['job_respond', { action: 'answer' }, 'apps:manage'],
    ] as const) {
      const deny = await srv.callTool(stdMemOnly.access_token, toolName, args);
      assert.equal(deny.status, 403, `${toolName} requires ${expectedScope}`);
      const www = deny.headers.get('www-authenticate') ?? '';
      assert.match(www, /Bearer error="insufficient_scope"/);
      assert.ok(www.includes(`scope="${expectedScope}"`) && www.includes('resource_metadata='));
      const errBody = deny.body as unknown as { error: string; scope?: string };
      assert.deepEqual([errBody.error, errBody.scope], ['insufficient_scope', expectedScope]);
    }
    const batchRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${stdMemOnly.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]),
    });
    assert.equal(batchRes.status, 400);
    assert.equal(((await batchRes.json()) as { error: { code: number } }).error.code, -32600);

    const chatgptClient = await srv.grants.registerCimdClient('https://chatgpt.com/connector_platform_toolbox_client');
    assert.equal(chatgptClient.verifiedOrigin, 'https://chatgpt.com');
    const chatgpt = await srv.enrollConnector({
      ownerDid: sess.ownerDid,
      clientId: chatgptClient.clientId,
      displayName: chatgptClient.displayName,
      grantedScopes: ['memory:read'],
      scope: 'memory:read',
    });
    assert.equal(chatgpt.entry.verifiedOrigin, 'https://chatgpt.com');
    const chatgptDeny = await srv.callTool(chatgpt.access_token, 'record_prepare', {
      items: [{ protocol: BILLS_URI, data: { payee: 'X' } }],
      idempotencyKey: 'k2',
    });
    assert.equal(chatgptDeny.status, 200);
    assert.equal(chatgptDeny.body.result?.isError, true);
    const openaiWww = (chatgptDeny.body.result?._meta?.['mcp/www_authenticate'] as string[] | undefined)?.[0] ?? '';
    assert.match(openaiWww, /^Bearer resource_metadata="/);
    assert.match(openaiWww, /error="insufficient_scope"/);
    assert.match(openaiWww, /scope="module:prepare"/);

    // Directory search, staging uninstalled directory module, rejecting custom schema invention, and pure read miss
    const dirList = await srv.callTool(full.access_token, 'protocol_list', { query: 'watchlist' });
    assert.ok(
      ((dirList.body.result?.structuredContent?.directoryModules as Array<{ uri: string }>) ?? []).some(
        m => m.uri === STOCKS_URI,
      ),
    );
    const stageUninstalled = await srv.callTool(full.access_token, 'record_prepare', {
      items: [{ protocol: STOCKS_URI, path: 'watchlist', data: { name: 'My research' } }],
      idempotencyKey: 'stage-msft-1',
    });
    const stagedJobId = String(stageUninstalled.body.result?.structuredContent?.jobId);
    assert.equal(stageUninstalled.body.result?.structuredContent?.status, 'queued');
    assert.equal(stageUninstalled.body.result?.structuredContent?.committed, false);
    assert.match(stagedJobId, /^job-/);
    const queuedStatus = await srv.callTool(full.access_token, 'job_status', { jobId: stagedJobId });
    assert.ok(
      ['queued', 'running', 'waiting_permission'].includes(String(queuedStatus.body.result?.structuredContent?.status)),
    );
    assert.equal(queuedStatus.body.result?.structuredContent?.job, undefined);

    const customMod = await srv.callTool(full.access_token, 'module_install', {
      slug: 'travel-passports',
      label: 'Travel Passports',
      idempotencyKey: 'custom-mod-1',
    });
    assert.equal(customMod.body.result?.isError, true);
    assert.equal(customMod.body.result?.structuredContent?.error, 'DIRECTORY_MODULE_REQUIRED');

    const missRead = await srv.callTool(full.access_token, 'record_search', {
      protocol: 'watchlist',
      path: 'watchlist',
    });
    assert.equal(missRead.body.result?.structuredContent?.status, 'access_needed');
    assert.equal(missRead.body.result?.structuredContent?.nextTool, 'module_install');
    assert.equal(missRead.body.result?.structuredContent?.jobId, undefined);

    // 4. SKILL.md parity, SEP-2127 Server Card, and Registry server.json
    const skillHttpText = await (await fetch(`${srv.baseUrl}/mcp/skill/SKILL.md`)).text();
    assert.equal(skillHttpText, BRIAND_AGENT_SKILL_MD);
    assert.equal(readFileSync(join(REPO_ROOT, 'skills/briand/SKILL.md'), 'utf8'), BRIAND_AGENT_SKILL_MD);
    assert.equal(
      readFileSync(join(REPO_ROOT, 'plugins/claude-code/skills/briand/SKILL.md'), 'utf8'),
      BRIAND_AGENT_SKILL_MD,
    );
    assert.match(skillHttpText, /^---\nname: briand\ndescription: Use when /);

    for (const cardPath of ['/mcp/server-card', '/.well-known/mcp/server-card.json']) {
      const cardRes = await fetch(`${srv.baseUrl}${cardPath}`);
      assert.equal(cardRes.status, 200);
      const card = (await cardRes.json()) as {
        $schema: string;
        name: string;
        version: string;
        description: string;
        remotes: Array<{ type: string; url: string; supportedProtocolVersions: string[] }>;
      };
      assert.equal(card.$schema, 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json');
      assert.equal(card.name, 'app.briand/mcp');
      assert.ok(card.version && card.description);
      assert.equal(card.remotes[0]?.type, 'streamable-http');
      assert.equal(card.remotes[0]?.url, `${srv.baseUrl}/mcp`);
      assert.ok(card.remotes[0]?.supportedProtocolVersions.includes('2025-11-25'));
      assert.equal(card.remotes[0]?.supportedProtocolVersions.includes('2026-07-28'), false);
    }
    const serverJson = JSON.parse(readFileSync(join(REPO_ROOT, 'server.json'), 'utf8')) as {
      $schema: string;
      name: string;
      remotes: Array<{ type: string; url: string }>;
    };
    assert.equal(serverJson.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
    assert.equal(serverJson.name, 'app.briand/mcp');
    assert.equal(serverJson.remotes[0]?.url, 'https://api.briand.app/mcp');

    // 5. Credential-free /api/connectors & ?connections=1 setup bundle, no legacy SQLite tables, and retired routes return 404
    const authHeaders = { Origin: DEFAULT_TEST_ORIGIN, Authorization: `Bearer ${sess.token}` };
    const plainList = (await (await fetch(`${srv.baseUrl}/api/connectors`, { headers: authHeaders })).json()) as {
      setup?: {
        mcpUrl: string;
        baseMcpUrl?: string;
        token?: string;
        claudeCodeCommand: string;
        claudeWebSettingsUrl: string;
        cursorDeepLink: string;
        vscodeDeepLink: string;
      };
      connections?: unknown;
      impacts?: Record<string, { grantGeneration: number }>;
    };
    assert.equal(plainList.setup?.mcpUrl, `${srv.baseUrl}/mcp`);
    assert.equal(plainList.setup?.baseMcpUrl, undefined);
    assert.equal(plainList.setup?.token, undefined);
    assert.equal(plainList.connections, undefined);
    assert.equal(plainList.impacts, undefined);

    const connList = (await (
      await fetch(`${srv.baseUrl}/api/connectors?connections=1`, { headers: authHeaders })
    ).json()) as {
      setup: {
        token?: string;
        mcpUrl: string;
        claudeCodeCommand: string;
        claudeWebSettingsUrl: string;
        cursorDeepLink: string;
        vscodeDeepLink: string;
      };
      connections?: unknown;
      impacts?: Record<string, { grantGeneration: number }>;
    };
    assert.equal(connList.setup.token, undefined);
    assert.equal(connList.setup.mcpUrl, `${srv.baseUrl}/mcp`);
    assert.equal(connList.setup.claudeCodeCommand.includes('/mcp/c/'), false);
    assert.equal(connList.setup.vscodeDeepLink.includes('/mcp/c/'), false);
    assert.equal(connList.setup.claudeWebSettingsUrl, 'https://claude.ai/settings/connectors');
    assert.ok(connList.setup.cursorDeepLink.startsWith('cursor://anysphere.cursor-deeplink/mcp/install'));
    assert.equal(connList.connections, undefined);
    assert.equal(connList.impacts?.chatgpt?.grantGeneration, 1);

    const tables = (
      srv.issuer.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>
    ).map(r => r.name);
    assert.equal(tables.includes('mcp_owner_context'), false);
    assert.equal(tables.includes('mcp_prepared_drafts'), false);
    assert.equal(srv.app.locals.getLegacyMcpTelemetryReport, undefined);

    const legacyTok = encodeURIComponent(full.access_token);
    for (const [method, path, extraHeaders] of [
      ['POST', `/mcp/c/${legacyTok}`, undefined],
      ['GET', `/mcp/c/${legacyTok}/openapi.json`, undefined],
      ['POST', `/mcp/c/${legacyTok}/tools/memory_recall`, undefined],
      ['GET', `/mcp/c/${legacyTok}/briand.mcpb`, undefined],
      ['GET', '/mcp/briand.mcpb', undefined],
      ['POST', '/mcp/tools/memory_recall', undefined],
      ['POST', '/api/connectors/enroll', authHeaders],
      ['POST', '/api/connectors/sync-context', authHeaders],
      ['POST', `/api/connectors/${full.entry.entryId}/token`, authHeaders],
    ] as const) {
      const r = await fetch(`${srv.baseUrl}${path}`, {
        method,
        headers: { ...(extraHeaders ?? {}), ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      assert.equal(r.status, 404, `retired ${method} ${path} returns 404`);
    }
    const openApiRes = await fetch(`${srv.baseUrl}/openapi.json`);
    assert.ok(
      openApiRes.status === 404 || !(openApiRes.headers.get('content-type') ?? '').includes('application/json'),
    );
    const preSignedAuthz = await fetch(
      `${srv.baseUrl}/oauth/authorize?client_id=${encodeURIComponent(loopbackClientId)}&redirect_uri=${encodeURIComponent('http://127.0.0.1:4321/callback')}&response_type=code&code_challenge=${computeS256CodeChallenge('chatgpt-pkce-verifier-0123456789abcdef')}&code_challenge_method=S256&resource=${encodeURIComponent(`${srv.baseUrl}/mcp/c/${full.access_token}`)}&scope=memory:read`,
      { headers: { Accept: 'application/json' }, redirect: 'manual' },
    );
    assert.equal(preSignedAuthz.status, 400);

    // Revoking connector immediately invalidates Bearer token
    const revokeRes = await fetch(`${srv.baseUrl}/api/connectors/${encodeURIComponent(full.entry.entryId)}/revoke`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(revokeRes.status, 200);
    assert.equal((await srv.rpc(full.access_token, 'ping', {}, { id: 100 })).status, 401);
  } finally {
    await srv.close();
  }
});

test('Owner consent narrowing, compound scopes, management auth, and single-module grant/revoke enforcement', async () => {
  const srv = await startMcpHttpTestServer({
    withBackgroundDwn: { prefix: 'p2a', startWithoutStock: true },
  });
  const f = srv.f!;
  const owner = srv.owner!;
  const ledger = srv.ledger!;

  try {
    // 1. Omitted scope defaults to memory:read; request-all honors narrowing to memory:read; refresh preserves it
    const omittedTok = await srv.enrollOAuthClient({});
    assert.equal(omittedTok.scope, 'memory:read');

    const narrowedTok = await srv.enrollOAuthClient({
      requestedScope: OAUTH_SUPPORTED_SCOPES.join(' '),
      approvedScopes: ['memory:read'],
    });
    assert.equal(narrowedTok.scope, 'memory:read');

    const refreshed = await exchangeOAuthToken<{ access_token: string; scope: string }>(srv.baseUrl, {
      grant_type: 'refresh_token',
      refresh_token: narrowedTok.refresh_token,
      client_id: narrowedTok.clientId,
      resource: `${srv.baseUrl}/mcp`,
    });
    assert.equal(refreshed.body.scope, 'memory:read');

    // 2. Preview-only cannot publish (compound all-of scope check returns 403 with both scopes)
    const previewTok = await srv.enrollOAuthClient({ approvedScopes: ['apps:manage', 'memory:read'] });
    const pubDeny = await srv.callTool(previewTok.access_token!, 'app_build', {
      request: 'Build a tracker',
      modules: [STOCKS_URI],
      publish: true,
      idempotencyKey: 'no-publish',
    });
    assert.equal(pubDeny.status, 403);
    assert.match(pubDeny.headers.get('www-authenticate') ?? '', /scope="apps:manage apps:publish"/);

    // 3. Sync-only connection spawns ZERO capture.records follow-up jobs
    const syncOnlyTok = await srv.enrollOAuthClient({
      approvedScopes: ['conversation:sync', 'memory:read'],
      memoryScopes: ['fact', 'session'],
    });
    const jobsBeforeSync = ledger.list(owner).length;
    const syncRes = await srv.callTool(syncOnlyTok.access_token!, 'conversation_sync', {
      externalId: 'sync-only-thread-1',
      title: 'Sync only thread',
      messages: [{ id: 'm1', role: 'user', content: 'Please add AAPL and MSFT to my watchlist.' }],
    });
    assert.equal(syncRes.status, 200);
    const syncJobId = String(syncRes.body.result?.structuredContent?.jobId);
    await until(
      () => ledger.get(owner, syncJobId).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, syncJobId)),
    );
    const newCaptureJobs = ledger
      .list(owner)
      .slice(0, ledger.list(owner).length - jobsBeforeSync)
      .filter(j => j.kind === 'capture.records');
    assert.equal(newCaptureJobs.length, 0);

    // 4. Pure read miss for read-only caller (without module:prepare) omits nextTool & creates zero jobs
    const readOnlyTok = await srv.enrollOAuthClient({ approvedScopes: ['module:read', 'memory:read'] });
    const jobsBeforeRead = ledger.list(owner).length;
    const missRes = await srv.callTool(readOnlyTok.access_token!, 'record_search', {
      protocol: STOCKS_URI,
      path: 'watchlist',
    });
    assert.equal(missRes.body.result?.structuredContent?.status, 'access_needed');
    assert.equal(missRes.body.result?.structuredContent?.nextTool, undefined);
    assert.equal(ledger.list(owner).length, jobsBeforeRead);

    // 5. Management auth rejects legacy Assistant read grant and unauthenticated connector mutations
    const { enbox } = await f.acquire();
    const delegateDid = enbox.delegateDid!;
    const signer = await (await enbox.agent.did.get({ didUri: delegateDid }))!.getSigner();
    const readGrant = f.sessionPayload.delegateGrants.find(msg => {
      const g = DwnPermissionGrant.parse(msg);
      return (
        g.scope.interface === 'Records' &&
        'module' in g.scope &&
        g.scope.module === BRIAND_PROTOCOL_URI &&
        g.scope.method === 'Read'
      );
    })!;
    const chal = await (
      await fetch(`${srv.baseUrl}/api/auth/challenge`, {
        method: 'POST',
        headers: { Origin: DEFAULT_TEST_ORIGIN, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json();
    const readProof = await syntheticAccountProof(chal, delegateDid, { ownerDid: owner, grant: readGrant }, data =>
      signer.sign({ data }),
    );
    const readOnlySession = await fetch(`${srv.baseUrl}/api/auth/session`, {
      method: 'POST',
      headers: { Origin: DEFAULT_TEST_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify(readProof),
    });
    assert.equal(readOnlySession.status, 401);

    const mgmtToken = await signInOwnerManagement(srv.baseUrl, f);
    for (const [path, body] of [
      [`/api/connectors/${readOnlyTok.entryId}/modules/revoke`, { module: EVENTS_URI }],
      [`/api/connectors/${readOnlyTok.entryId}/revoke`, {}],
    ] as const) {
      assert.equal(
        (
          await fetch(`${srv.baseUrl}${path}`, {
            method: 'POST',
            headers: { Origin: DEFAULT_TEST_ORIGIN, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          })
        ).status,
        401,
      );
    }

    // 6. POST /api/connectors/:entryId/modules/grant enforces reserved check, scope ceilings, and wallet approval
    const mgmtPost = (path: string, body: Record<string, unknown>) =>
      fetch(`${srv.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          Origin: DEFAULT_TEST_ORIGIN,
          Authorization: `Bearer ${mgmtToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    const postGrant = (entryId: string, body: Record<string, unknown>) =>
      mgmtPost(`/api/connectors/${entryId}/modules/grant`, body);
    assert.equal(
      (await postGrant(readOnlyTok.entryId, { module: WORKSPACE_PROTOCOL_URI, access: 'read' })).status,
      400,
    );
    assert.equal((await postGrant(narrowedTok.entryId, { module: EVENTS_URI, access: 'read' })).status, 400);
    assert.equal((await postGrant(readOnlyTok.entryId, { module: EVENTS_URI, access: 'write' })).status, 400);
    assert.equal((await postGrant(readOnlyTok.entryId, { module: EVENTS_URI, access: 'read' })).status, 403);

    await f.approveModule(EVENTS_BUNDLE);
    await srv.dwn!.execute({
      operation: 'commit',
      module: EVENTS_URI,
      path: 'event',
      operationId: 'seed-event-1',
      data: { title: 'Team Sync', startsAt: '2026-12-20T15:00:00Z' },
    });
    const readEntryBefore = srv.grants.getConnectorById(readOnlyTok.entryId)!;
    const okGrant = await postGrant(readOnlyTok.entryId, { module: EVENTS_URI, access: 'read' });
    assert.equal(okGrant.status, 200);
    const okGrantJson = (await okGrant.json()) as {
      connector: { grantGeneration: number; moduleAccess?: Record<string, string> };
    };
    assert.equal(okGrantJson.connector.grantGeneration, readEntryBefore.grantGeneration);
    assert.equal(okGrantJson.connector.moduleAccess?.[EVENTS_URI], 'read');

    const readMcp = new MemoryMcpServer({
      ownerDid: owner,
      connectorEntry: () => srv.grants.getConnectorById(readOnlyTok.entryId),
      background: srv.workspace,
      store: new InMemoryMcpStore(),
      siteOrigin: 'https://briand.example',
    });
    const foundEvents = (await readMcp.callTool('record_search', { protocol: EVENTS_URI, path: 'event' })) as {
      records: Array<{ data: { title: string } }>;
    };
    assert.equal(foundEvents.records.length, 1);
    assert.equal(foundEvents.records[0]!.data.title, 'Team Sync');

    // 7. Single-module revoke keeps connector + sibling active without bumping generation, and blocks pending writes
    await f.approveModule(f.stockBundle);
    const writerTok = await srv.enrollOAuthClient({ approvedScopes: ['module:read', 'module:prepare', 'memory:read'] });
    const writerEntry = srv.grants.getConnectorById(writerTok.entryId)!;
    srv.grants.approveConnectorModules(
      owner,
      writerEntry.spiffeId,
      writerEntry.grantGeneration,
      [STOCKS_URI, EVENTS_URI],
      'write',
    );

    const revokeModRes = await mgmtPost(`/api/connectors/${writerEntry.entryId}/modules/revoke`, {
      module: STOCKS_URI,
    });
    assert.equal(revokeModRes.status, 200);
    const revokedModJson = (await revokeModRes.json()) as {
      connector: {
        grantGeneration: number;
        revokedAt?: string;
        moduleAccess?: Record<string, string>;
        allowedProtocols: string[];
      };
    };
    assert.equal(revokedModJson.connector.grantGeneration, writerEntry.grantGeneration);
    assert.equal(revokedModJson.connector.revokedAt, undefined);
    assert.equal(revokedModJson.connector.moduleAccess?.[STOCKS_URI], undefined);
    assert.equal(revokedModJson.connector.allowedProtocols.includes(STOCKS_URI), false);
    assert.equal(revokedModJson.connector.moduleAccess?.[EVENTS_URI], 'write');

    const prepAfterRevoke = await srv.callTool(writerTok.access_token!, 'record_prepare', {
      items: [{ protocol: STOCKS_URI, path: 'watchlist', data: { name: 'Blocked after module revoke' } }],
      sourceText: 'Save watchlist Blocked after module revoke.',
      idempotencyKey: 'blocked-after-single-revoke',
    });
    const prepJobId = String(prepAfterRevoke.body.result?.structuredContent?.jobId);
    await until(
      () => ledger.get(owner, prepJobId).status === 'waiting_permission',
      () => JSON.stringify(ledger.get(owner, prepJobId)),
    );
    const waitedJob = ledger.get(owner, prepJobId);
    assert.equal(waitedJob.error?.code, 'CAPTURE_MODULE_ACCESS_REQUIRED');
    assert.equal(
      (waitedJob.result as { permissionRequest?: { connectorName?: string } })?.permissionRequest?.connectorName,
      writerEntry.displayName,
    );

    // 8. module_install access-only requires stable idempotencyKey
    const missingKeyInstall = await srv.callTool(writerTok.access_token!, 'module_install', {
      protocol: STOCKS_URI,
      access: 'read',
    });
    assert.equal(missingKeyInstall.body.result?.isError, true);
  } finally {
    await srv.close();
  }
});

test('Real @modelcontextprotocol/sdk client conformance, 2 registrations, injected-clock refresh across restart, and isolated revocation', async () => {
  let clockMs = Date.UTC(2026, 11, 15, 12, 0, 0);
  const srv = await startMcpHttpTestServer({
    withBackgroundDwn: { prefix: 'p2b', startWithoutStock: true },
    now: () => clockMs,
    accessTokenTtlSeconds: 300,
  });
  const f = srv.f!;
  const owner = srv.owner!;
  const ledger = srv.ledger!;
  const allMemScopes: ConnectorMemoryScope[] = ['fact', 'preference', 'decision', 'constraint', 'session'];

  try {
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'collaboration')!, false);
    await f.approveModule(PROTOCOL_CATALOG.find(b => b.id === 'tasks')!);

    const regA = await srv.enrollOAuthClient({
      clientName: 'SDK Client A',
      redirectUri: 'http://127.0.0.1:9922/cb',
      approvedScopes: [
        'memory:read',
        'memory:propose',
        'conversation:sync',
        'session:read',
        'module:read',
        'module:prepare',
        'offline_access',
      ],
      memoryScopes: allMemScopes,
    });
    const regB = await srv.enrollOAuthClient({
      clientName: 'SDK Client B',
      redirectUri: 'http://127.0.0.1:9922/cb',
      approvedScopes: ['memory:read', 'module:read', 'offline_access'],
      memoryScopes: allMemScopes,
    });
    assert.equal(regA.expires_in, 300, 'honors short configurable TTL without 30-day floor');

    // Real @modelcontextprotocol/sdk Client over StreamableHTTPClientTransport
    const connectSdk = async (name: string) => {
      const transport = new StreamableHTTPClientTransport(new URL(`${srv.baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${regA.access_token}` } },
      });
      const client = new Client({ name, version: '1.0.0' });
      await client.connect(transport);
      return client;
    };
    const sdkClientA = await connectSdk('conformance-client-a');
    assert.ok((await sdkClientA.listTools()).tools.some(t => t.name === 'record_prepare'));
    assert.ok((await sdkClientA.listTools()).tools.some(t => t.name === 'memory_propose'));
    assert.ok((await sdkClientA.listPrompts()).prompts.some(p => p.name === 'save-to-briand'));
    assert.ok((await sdkClientA.listResources()).resources.some(r => r.uri === 'briand://collections'));

    // Duplicate record_prepare after disconnect yields ONE independently decrypted DWN record
    const taskArgs = {
      items: [{ protocol: TASKS_URI, path: 'task', data: { title: 'Renew passport', state: 'todo' } }],
      sourceText: 'Add a task to renew passport.',
      idempotencyKey: 'sdk-renew-passport',
    };
    const firstJobId = (
      (await sdkClientA.callTool({ name: 'record_prepare', arguments: taskArgs })) as unknown as {
        structuredContent: { jobId: string };
      }
    ).structuredContent.jobId;
    await sdkClientA.close();

    const sdkClientA2 = await connectSdk('conformance-client-a-reconnect');
    const secondJobId = (
      (await sdkClientA2.callTool({ name: 'record_prepare', arguments: taskArgs })) as unknown as {
        structuredContent: { jobId: string };
      }
    ).structuredContent.jobId;
    assert.equal(secondJobId, firstJobId);

    await until(
      () => ledger.get(owner, firstJobId).status === 'waiting_permission',
      () => JSON.stringify(ledger.get(owner, firstJobId)),
    );
    await srv.workspace.authorizeJob(owner, firstJobId, [TASKS_URI], 'write');
    await until(
      () => ledger.get(owner, firstJobId).status === 'succeeded',
      () => JSON.stringify(ledger.get(owner, firstJobId)),
    );
    const taskRows = await srv.workspace.capture.records(owner, TASKS_URI, 'task');
    assert.equal(taskRows.length, 1);
    assert.equal(taskRows[0]!.data.title, 'Renew passport');

    // Two proposed decisions create ZERO conversation messages & distinguish saved_for_review vs confirmed
    const messagesBefore = (await srv.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'message')).length;
    const batchProposed = (await sdkClientA2.callTool({
      name: 'memory_propose',
      arguments: {
        idempotencyKey: 'two-decisions-1',
        items: [
          { content: 'Chose PostgreSQL for analytics.', kind: 'decision', category: 'project' },
          { content: 'Prefer dark mode on desktop.', kind: 'preference', category: 'preference' },
        ],
      },
    })) as unknown as { content: Array<{ text: string }>; structuredContent: { results: Array<{ jobId: string }> } };
    const [memJob1, memJob2] = batchProposed.structuredContent.results.map(r => r.jobId);
    assert.ok(batchProposed.content[0]!.text.includes(memJob1!) && batchProposed.content[0]!.text.includes(memJob2!));
    await until(
      () => ledger.get(owner, memJob1!).status === 'succeeded' && ledger.get(owner, memJob2!).status === 'succeeded',
      () => 'memory jobs finish',
    );
    assert.equal((await srv.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'message')).length, messagesBefore);

    const statusBefore = (await sdkClientA2.callTool({
      name: 'job_status',
      arguments: { jobId: memJob1 },
    })) as unknown as {
      structuredContent: { memoryState: string; memoryId: string; reviewUrl?: string };
    };
    assert.equal(statusBefore.structuredContent.memoryState, 'saved_for_review');
    assert.ok(statusBefore.structuredContent.reviewUrl?.includes(statusBefore.structuredContent.memoryId));
    assert.match(resultText(statusBefore.structuredContent as Record<string, unknown>), /Saved for owner review/);

    const memRow1 = (await srv.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory')).find(
      r => r.id === statusBefore.structuredContent.memoryId,
    )!;
    await srv.coordinator!.executeBackgroundData(owner, {
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      operationId: 'confirm-mem-1',
      recordId: memRow1.id,
      expectedDataCid: memRow1.dataCid,
      data: { ...memRow1.data, status: 'confirmed' },
    });
    const statusAfter = (await sdkClientA2.callTool({
      name: 'job_status',
      arguments: { jobId: memJob1 },
    })) as unknown as {
      structuredContent: { memoryState: string; citationUrl?: string };
    };
    assert.equal(statusAfter.structuredContent.memoryState, 'confirmed');
    assert.ok(
      statusAfter.structuredContent.citationUrl?.includes(`?view=memory&memory=${encodeURIComponent(memRow1.id)}`),
    );

    // Identically titled conversation_sync threads stay distinct; replayed chunk creates zero duplicate messages
    const sync1 = (await sdkClientA2.callTool({
      name: 'conversation_sync',
      arguments: {
        title: 'Weekly Sync',
        idempotencyKey: 'thread-key-1',
        messages: [{ id: 'msg-1', role: 'user', content: 'First weekly sync agenda.' }],
      },
    })) as unknown as { structuredContent: { jobId: string; externalId: string } };
    const sync2 = (await sdkClientA2.callTool({
      name: 'conversation_sync',
      arguments: {
        title: 'Weekly Sync',
        idempotencyKey: 'thread-key-2',
        messages: [{ id: 'msg-1', role: 'user', content: 'Second weekly sync agenda.' }],
      },
    })) as unknown as { structuredContent: { jobId: string; externalId: string } };
    assert.notEqual(sync1.structuredContent.externalId, sync2.structuredContent.externalId);
    await until(
      () =>
        ledger.get(owner, sync1.structuredContent.jobId).status === 'succeeded' &&
        ledger.get(owner, sync2.structuredContent.jobId).status === 'succeeded',
      () => 'sync threads finish',
    );
    assert.equal((await srv.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'conversation')).length, 2);

    const replayChunk = (await sdkClientA2.callTool({
      name: 'conversation_sync',
      arguments: {
        externalId: sync1.structuredContent.externalId,
        title: 'Weekly Sync',
        messages: [
          { id: 'msg-1', role: 'user', content: 'First weekly sync agenda.' },
          { id: 'msg-1', role: 'user', content: 'First weekly sync agenda.' },
          { id: 'msg-2', role: 'assistant', content: 'Noted the agenda.' },
        ],
      },
    })) as unknown as { structuredContent: { jobId: string; duplicateCount: number } };
    assert.equal(replayChunk.structuredContent.duplicateCount, 1);
    await until(
      () => ledger.get(owner, replayChunk.structuredContent.jobId).status === 'succeeded',
      () => 'replay chunk finishes',
    );
    const thread1Id = (ledger.get(owner, sync1.structuredContent.jobId).result as { conversationId: string })
      .conversationId;
    const thread1Messages = (await srv.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'message')).filter(
      m => m.data.conversationId === thread1Id,
    );
    assert.equal(thread1Messages.length, 2);
    await sdkClientA2.close();

    // Advance injected clock past 300s expiry -> 401 -> cold restart on same SQLite + same port -> both refresh -> revoking A isolates B
    clockMs += 305_000;
    assert.equal(
      (await srv.rpc(regA.access_token!, 'ping', {}, { id: 40, headers: { Connection: 'close' } })).status,
      401,
    );

    await srv.restart({ keepPort: true });
    const refreshClient = async (refreshToken: string, clientId: string) => {
      const res = await exchangeOAuthToken<{ access_token: string; refresh_token: string }>(
        srv.baseUrl,
        {
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: clientId,
          resource: `${srv.baseUrl}/mcp`,
        },
        { Connection: 'close' },
      );
      assert.equal(res.status, 200);
      return res.body;
    };
    const rotB = await refreshClient(regB.refresh_token!, regB.clientId);
    const rotA = await refreshClient(regA.refresh_token!, regA.clientId);

    const mgmtToken = await signInOwnerManagement(srv.baseUrl, f);
    const revokeA = await fetch(`${srv.baseUrl}/api/connectors/${encodeURIComponent(regA.entryId)}/revoke`, {
      method: 'POST',
      headers: {
        Origin: DEFAULT_TEST_ORIGIN,
        Authorization: `Bearer ${mgmtToken}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(revokeA.status, 200);
    assert.equal((await srv.rpc(rotA.access_token, 'ping', {}, { id: 42 })).status, 401);
    assert.equal((await srv.rpc(rotB.access_token, 'ping', {}, { id: 43 })).status, 200);
  } finally {
    await srv.close();
  }
});
