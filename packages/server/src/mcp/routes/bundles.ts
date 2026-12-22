import { BRIAND_MARK_SVG } from '../brand.js';
import type { ConnectorConnectionBundle } from './registry.js';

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

function buildClaudeDesktopBridgeScript(publicMcpUrl: string): string {
  // Credential-free OAuth 2.1 PKCE stdio bridge for Claude Desktop (stores user's own tokens locally at 0600).
  return [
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
}

export function buildClaudeDesktopBundleZip(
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
    description: 'Briand, your AI sidekick: your memories and collections from your own Enbox Node, in Claude Desktop.',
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

  const bridgeScript = buildClaudeDesktopBridgeScript(publicMcpUrl);

  return buildStoredZipArchive([
    { name: 'manifest.json', content: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
    { name: 'server/index.js', content: Buffer.from(bridgeScript, 'utf8') },
    ...(ext === 'mcpb' ? [{ name: 'icon.svg', content: Buffer.from(BRIAND_MARK_SVG, 'utf8') }] : []),
  ]);
}

export function buildPublicOAuthSetupBundle(baseUrl: string): ConnectorConnectionBundle {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const mcpUrl = `${cleanBase}/mcp`;
  const cursorConfigBase64 = Buffer.from(JSON.stringify({ url: mcpUrl }), 'utf8').toString('base64');
  const vscodePayload = encodeURIComponent(JSON.stringify({ name: 'briand', type: 'http', url: mcpUrl }));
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
