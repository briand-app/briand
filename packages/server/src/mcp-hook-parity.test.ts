import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { normalizeSlotKey as normalizeMemorySlotKey } from '@briand/shared/memory';
import {
  createJsonlUserLineScanner,
  detectSecretLeak,
  extractHookMemoryMarkers,
  normalizeSlotKey,
} from '@briand/shared/memory-extraction-rules';
import { executeMcpJsonRpcBody } from './mcp/routes/mcp-dispatch.js';
import type { MemoryMcpServer } from './mcp/server/index.js';
import { getToolSchemaValidator } from './mcp/tool-contracts.js';
import { until } from './test-support/background-workspace-harness.js';
import { createInMemoryMcpTestContext, createMockSafety } from './test-support/in-memory-mcp-store.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const SHARED_RULES_PATH = join(REPO_ROOT, 'packages/shared/src/memory-extraction-rules.mjs');
const PLUGIN_RULES_PATH = join(REPO_ROOT, 'plugins/claude-code/scripts/memory-extraction-rules.mjs');
const PLUGIN_HOOKS_PATH = join(REPO_ROOT, 'plugins/claude-code/scripts/briand-hooks.mjs');

const mcpErrResponse = (id: string | undefined, code: string, message = code) =>
  new Response(
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [{ type: 'text', text: message }],
        structuredContent: { error: code, message },
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );

function makeMcpFetch(mcp: MemoryMcpServer) {
  let calls = 0;
  const fetchImpl = async (_url: string, init?: RequestInit) => {
    calls += 1;
    const rpc = JSON.parse(String(init?.body ?? '{}')) as {
      id?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    try {
      const out = await mcp.callTool(rpc.params?.name ?? '', rpc.params?.arguments ?? {});
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: out } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (err) {
      const e = err as { code?: string; message?: string };
      return mcpErrResponse(rpc.id, e.code ?? 'tool_error', e.message ?? 'tool error');
    }
  };
  return { fetchImpl, getCalls: () => calls };
}

const writeUserTranscript = (filePath: string, contents: string[]) =>
  writeFileSync(
    filePath,
    `${contents.map(content => JSON.stringify({ type: 'user', message: { role: 'user', content } })).join('\n')}\n`,
  );

test('C5 parity: shared and plugin memory-extraction-rules.mjs are byte-identical and match fixture corpus + SECRET_RE', async () => {
  assert.deepEqual(
    readFileSync(PLUGIN_RULES_PATH),
    readFileSync(SHARED_RULES_PATH),
    'plugins/claude-code/scripts/memory-extraction-rules.mjs must stay byte-identical to packages/shared/src/memory-extraction-rules.mjs',
  );

  const pluginRules = await import(PLUGIN_RULES_PATH);
  const fixtures = JSON.parse(
    readFileSync(join(REPO_ROOT, 'packages/shared/src/memory-extraction-fixtures.json'), 'utf8'),
  ) as {
    transcriptCases: Array<{ name: string; entry: unknown; expectedUserText: string | null }>;
    extractionCases: Array<{
      name: string;
      text: string;
      expected: Array<{ kind: string; category: string; content: string; slotKey?: string }>;
      expectedDroppedCredentials?: number;
    }>;
  };

  const scanEntry = (createScanner: typeof createJsonlUserLineScanner, entry: unknown) => {
    const scanner = createScanner();
    scanner.feed(JSON.stringify(entry));
    const scanned = scanner.finish();
    assert.equal(scanned.complete, true);
    return scanned.userText ?? null;
  };
  for (const tc of fixtures.transcriptCases) {
    assert.equal(scanEntry(createJsonlUserLineScanner, tc.entry), tc.expectedUserText, tc.name);
    assert.equal(scanEntry(pluginRules.createJsonlUserLineScanner, tc.entry), tc.expectedUserText, tc.name);
  }
  for (const raw of [
    undefined,
    '',
    'a',
    '  Db.Engine  ',
    '--remodel:tile--',
    'a'.repeat(130),
    `${'a'.repeat(119)}-b`,
  ]) {
    assert.equal(normalizeSlotKey(raw), normalizeMemorySlotKey(raw));
    assert.equal(pluginRules.normalizeSlotKey(raw), normalizeSlotKey(raw));
  }
  for (const ec of fixtures.extractionCases) {
    const serverRes = extractHookMemoryMarkers(ec.text);
    assert.deepEqual(pluginRules.extractHookMemoryMarkers(ec.text), serverRes, ec.name);
    assert.deepEqual(
      serverRes.markers.map(m => ({
        kind: m.kind,
        category: m.category,
        content: m.content,
        ...(m.slotKey ? { slotKey: m.slotKey } : {}),
      })),
      ec.expected,
      ec.name,
    );
    if (ec.expectedDroppedCredentials !== undefined)
      assert.equal(serverRes.droppedCredentials, ec.expectedDroppedCredentials);
  }

  const secrets = [
    'Decision: Set PASSWORD=supersecret123 in staging.',
    'Decision: Configure PASSWD=mytopsecret99 on worker.',
    'Decision: Use API_KEY=abcdef1234567890 for geocoding.',
    'Decision: Keep SECRET=my_signing_secret_42 in env.',
    'Decision: Store ACCESS_TOKEN=tok_live_abcdef12345678.',
    `Decision: Slack bot uses ${['xoxb', '1234567890', 'abcdef1234567890'].join('-')}.`,
    `Decision: GitHub token is ${['ghu', '1234567890abcdefghij1234'].join('_')}.`,
    `Decision: GitHub server token is ${['ghs', '1234567890abcdefghij1234'].join('_')}.`,
    `Decision: GitHub refresh token is ${['ghr', '1234567890abcdefghij1234'].join('_')}.`,
    'Decision: JWK key {"kty":"OKP","d":"abcdefghijklmnopqrstuvwxyz012345"} saved.',
    'Decision: Wallet seed phrase: abandon ability able about above absent absorb abstract absurd abuse access accident.',
    'Decision: Short JWT eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.abcdefgh1234 for test.',
  ];
  for (const line of secrets) {
    assert.equal(detectSecretLeak(line), true, line);
    assert.equal(pluginRules.detectSecretLeak(line), true, line);
    const extracted = extractHookMemoryMarkers(line);
    assert.deepEqual([extracted.markers.length, extracted.droppedCredentials], [0, 1]);
  }
  for (const benign of [
    'Decision: Keep master keys and passwords out of source control.',
    'Preference: I prefer concise summaries with clear next steps.',
    'Constraint: Always verify JWT signatures before trusting claims.',
  ]) {
    assert.equal(detectSecretLeak(benign), false);
    assert.equal(pluginRules.detectSecretLeak(benign), false);
    assert.equal(extractHookMemoryMarkers(benign).markers.length, 1);
  }
});

test('Claude Code plugin metadata, hooks.json, tarball files, memory_propose schema, and coreContext fallback', async () => {
  const readJson = (rel: string) => JSON.parse(readFileSync(join(REPO_ROOT, rel), 'utf8'));
  assert.equal(
    (readJson('.claude-plugin/marketplace.json').plugins as Array<{ name: string; source: string }>).some(
      p => p.name === 'briand' && p.source === './plugins/claude-code',
    ),
    true,
  );
  const pluginJson = readJson('plugins/claude-code/.claude-plugin/plugin.json');
  assert.equal(pluginJson.name, 'briand');
  assert.ok(pluginJson.author?.name);
  assert.equal(pluginJson.icon, './.claude-plugin/icon.png');
  assert.equal(pluginJson.mcpServers, './.mcp.json');
  assert.deepEqual(pluginJson.network?.hosts, ['private-mcp.briand.app']);
  assert.equal(readJson('plugins/claude-code/.mcp.json').mcpServers.briand.url, 'https://private-mcp.briand.app/mcp');

  const hooksJson = readJson('plugins/claude-code/hooks/hooks.json').hooks as Record<
    string,
    Array<{ hooks: Array<{ command: string }> }>
  >;
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', 'PreCompact', 'SessionEnd']) {
    assert.ok((hooksJson[event]?.[0]?.hooks?.[0]?.command ?? '').includes('${CLAUDE_PLUGIN_ROOT}'));
  }

  const tmp = mkdtempSync(join(tmpdir(), 'briand-hook-pkg-'));
  try {
    const packRes = await execFileAsync('npm', ['pack', '--pack-destination', tmp], {
      cwd: join(REPO_ROOT, 'plugins/claude-code'),
    });
    const tarList = (await execFileAsync('tar', ['-tzf', join(tmp, packRes.stdout.trim().split('\n').pop()!)])).stdout;
    for (const file of [
      '.claude-plugin/icon.png',
      '.mcp.json',
      'bin/briand-hooks.mjs',
      'scripts/memory-extraction-rules.mjs',
      'skills/briand/SKILL.md',
      'hooks/hooks.json',
    ]) {
      assert.ok(tarList.includes(`package/${file}`), `tarball includes ${file}`);
    }

    const pluginMod = await import(PLUGIN_HOOKS_PATH);
    let capturedArgs: Record<string, unknown> | undefined;
    const auth = {
      mcpUrl: 'https://api.briand.app/mcp',
      clientId: 'schema-hook-client',
      authEpoch: 'e-schema',
      accessToken: 'tok',
      ownerDid: 'did:example:hook-schema',
      connectorEntryId: 'conn-schema',
      grantGeneration: 1,
      scope: 'memory:read memory:propose offline_access',
    };
    await pluginMod.runHookFromPayload(
      'PreCompact',
      {
        session_id: `sess-schema-${'x'.repeat(140)}`,
        transcriptText: 'User: Decision: Always validate MCP hook payloads against the advertised JSON Schema.',
      },
      {
        stateDir: join(tmp, 'schema'),
        forceEnabled: true,
        auth,
        callTool: async (name: string, args: Record<string, unknown>) => {
          if (name === 'memory_propose') capturedArgs = args;
          return { stagedCount: 1, results: [{ deduplicated: false }] };
        },
      },
    );
    assert.equal(Boolean(getToolSchemaValidator('memory_propose')!(capturedArgs)), true);

    const coreCall = async () => ({
      memories: [],
      coreContext: [{ id: 'core-1', kind: 'constraint', content: 'Always use TypeScript strict mode.' }],
    });
    const started = await pluginMod.runHookFromPayload(
      'SessionStart',
      { session_id: 's-core' },
      { stateDir: join(tmp, 'core'), auth, forceEnabled: true, callTool: coreCall },
    );
    assert.match(started.injectedContext ?? '', /Always use TypeScript strict mode\./);
    assert.equal(
      (
        await pluginMod.runHookFromPayload(
          'UserPromptSubmit',
          { session_id: 's-core', prompt: 'hi' },
          { stateDir: join(tmp, 'core'), auth, forceEnabled: true, callTool: coreCall },
        )
      ).injectedContext,
      undefined,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Real MemoryMcpServer hook integration: interrupted regrouping, HTTP 200 error isolation, and rate-limit retries', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'briand-hook-mcp-'));
  try {
    const pluginMod = await import(PLUGIN_HOOKS_PATH);
    const makeState = (
      name: string,
      ownerDid: string,
      entry: { clientId: string; entryId: string; grantGeneration: number },
    ) => {
      const stateDir = join(tmp, name);
      const auth = {
        mcpUrl: 'https://api.briand.app/mcp',
        clientId: entry.clientId,
        authEpoch: `e-${name}`,
        accessToken: 'fake-token',
        ownerDid,
        connectorEntryId: entry.entryId,
        grantGeneration: entry.grantGeneration,
        scope: 'memory:read memory:propose offline_access',
      };
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ enabled: true }), { mode: 0o600 });
      writeFileSync(join(stateDir, 'auth.json'), JSON.stringify(auth), { mode: 0o600 });
      return { stateDir, auth };
    };

    // 1. 40-item interrupted delivery after first 20 regroups cleanly with MemoryMcpServer -> 40 unique proposals
    const regroupCtx = await createInMemoryMcpTestContext({
      ownerDid: 'did:example:hook-regroup',
      clientId: 'hook-regroup',
      withRegistry: true,
      background: 'stub',
      grantedScopes: ['memory:read', 'memory:propose'],
      maxWritesPerMinute: 100,
    });
    try {
      const { stateDir, auth } = makeState('regroup', regroupCtx.ownerDid, regroupCtx.entry);
      const t40 = join(tmp, 't40.jsonl');
      writeUserTranscript(
        t40,
        Array.from({ length: 40 }, (_, i) => `Decision: Keep invariant rule #${i + 1} documented.`),
      );
      let calls = 0;
      await pluginMod.runHookFromPayload(
        'PreCompact',
        { session_id: 'sess-40', transcript_path: t40 },
        {
          stateDir,
          auth,
          forceEnabled: true,
          callTool: async (name: string, args: Record<string, unknown>) => {
            if (++calls === 2) throw new Error('simulated crash after first 20');
            return regroupCtx.mcp.callTool(name, args);
          },
        },
      );
      assert.equal(regroupCtx.bg!.ledger.list(regroupCtx.ownerDid).length, 20);
      const flushed = await pluginMod.flushPendingProposals({
        stateDir,
        auth,
        callTool: (name: string, args: Record<string, unknown>) => regroupCtx.mcp.callTool(name, args),
      });
      assert.equal(flushed.remainingCount, 0);
      assert.equal(regroupCtx.bg!.ledger.list(regroupCtx.ownerDid).length, 40);
    } finally {
      regroupCtx.close();
    }

    // 2. Real HTTP 200 MCP error envelopes isolate FORBIDDEN_SCOPE & JEV_BLOCKED while keeping SAFETY_UNAVAILABLE/REVOKED queued
    const stagedPref: Array<{ kind?: string }> = [];
    const prefCtx = await createInMemoryMcpTestContext({
      ownerDid: 'did:example:hook-err',
      clientId: 'hook-pref',
      withRegistry: true,
      background: 'stub',
      allowedMemoryScopes: ['preference'],
      grantedScopes: ['memory:read', 'memory:propose'],
      maxWritesPerMinute: 100,
      onSubmit: (_j, input, dup) => {
        if (!dup) stagedPref.push((input as { memory: { kind?: string } }).memory);
      },
    });
    const jevCtx = await createInMemoryMcpTestContext({
      ownerDid: 'did:example:hook-err',
      clientId: 'hook-jev',
      withRegistry: true,
      background: 'stub',
      grantedScopes: ['memory:read', 'memory:propose'],
      maxWritesPerMinute: 100,
      safety: createMockSafety(s => s.includes('BAD_POLICY_TEXT')),
    });
    try {
      const checkIsolation = async (name: string, ctx: typeof prefCtx, lines: string[], expectedReason: string) => {
        const { stateDir, auth } = makeState(name, ctx.ownerDid, ctx.entry);
        const tPath = join(tmp, `${name}.jsonl`);
        writeUserTranscript(tPath, lines);
        const { fetchImpl, getCalls } = makeMcpFetch(ctx.mcp);
        await pluginMod.runHookFromPayload(
          'PreCompact',
          { session_id: name, transcript_path: tPath },
          { stateDir, auth, forceEnabled: true, fetchImpl },
        );
        const status = pluginMod.computeStatus(stateDir);
        assert.deepEqual([status.pendingProposalCount, status.rejectedProposalCount], [0, 1]);
        const sessions = JSON.parse(readFileSync(join(stateDir, 'hook-sessions.json'), 'utf8')) as Record<
          string,
          { rejectedProposals: Array<{ reason: string; content: string }> }
        >;
        const rejected = Object.values(sessions)[0]!.rejectedProposals[0]!;
        assert.equal(rejected.reason, expectedReason);
        const beforeFlush = getCalls();
        await pluginMod.flushPendingProposals({ stateDir, auth, fetchImpl });
        assert.equal(getCalls(), beforeFlush, 'immediate flush must not resubmit quarantined item');
        return { stateDir, auth, status, rejected };
      };

      await checkIsolation(
        'err-pref',
        prefCtx,
        [
          'Decision: Disallowed decision item one.',
          'Preference: Prefer dark theme in editor.',
          'Preference: Prefer concise diffs.',
        ],
        'FORBIDDEN_SCOPE',
      );
      assert.equal(stagedPref.length, 2);
      assert.ok(stagedPref.every(m => m.kind === 'preference'));

      const jevOut = await checkIsolation(
        'err-jev',
        jevCtx,
        [
          'Preference: Contains BAD_POLICY_TEXT marker.',
          'Preference: Keep clean spacing.',
          'Preference: Use monospace logs.',
        ],
        'JEV_BLOCKED',
      );
      assert.equal(jevCtx.bg!.ledger.list(jevCtx.ownerDid).length, 2);
      assert.match(jevOut.status.nextStep, /refused by policy/i);
      assert.equal(jevOut.rejected.content, '[redacted]');

      for (const code of ['SAFETY_UNAVAILABLE', 'REVOKED']) {
        const { stateDir, auth } = makeState(`err-${code}`, jevCtx.ownerDid, jevCtx.entry);
        const tC = join(tmp, `tC-${code}.jsonl`);
        writeUserTranscript(tC, ['Preference: Keep pending during outage.']);
        const resC = await pluginMod.runHookFromPayload(
          'PreCompact',
          { session_id: `err-${code}`, transcript_path: tC },
          { stateDir, auth, forceEnabled: true, fetchImpl: async () => mcpErrResponse('1', code) },
        );
        assert.equal(resC.failOpen, true);
        const stC = pluginMod.computeStatus(stateDir);
        assert.deepEqual([stC.pendingProposalCount, stC.rejectedProposalCount], [1, 0]);
      }
    } finally {
      prefCtx.close();
      jevCtx.close();
    }

    // 3. Rate-limit retries against real MemoryMcpServer (one-line & separate-lines) never collide with IDEMPOTENCY_CONFLICT
    for (const [name, contents] of [
      ['one-line', [Array.from({ length: 40 }, (_, i) => `Preference: One-line item #${i + 1}.`).join('\n')]],
      ['separate-lines', Array.from({ length: 40 }, (_, i) => `Preference: Separate-line item #${i + 1}.`)],
    ] as const) {
      let clockMs = 1_800_000_000_000;
      const rlCtx = await createInMemoryMcpTestContext({
        ownerDid: 'did:example:hook-rl',
        clientId: `rl-${name}`,
        withRegistry: true,
        background: 'stub',
        grantedScopes: ['memory:read', 'memory:propose'],
        now: () => clockMs,
      });
      try {
        const { stateDir, auth } = makeState(`rl-${name}`, rlCtx.ownerDid, rlCtx.entry);
        const tPath = join(tmp, `rl-${name}.jsonl`);
        writeUserTranscript(tPath, [...contents]);
        const callTool = (tool: string, args: Record<string, unknown>) => rlCtx.mcp.callTool(tool, args);
        const first = await pluginMod.runHookFromPayload(
          'PreCompact',
          { session_id: `rl-${name}`, transcript_path: tPath },
          { stateDir, auth, forceEnabled: true, now: () => clockMs, callTool },
        );
        assert.deepEqual(
          [first.rateLimited, first.remainingCount, rlCtx.bg!.ledger.list(rlCtx.ownerDid).length],
          [true, 20, 20],
        );
        clockMs += 70_000;
        const flushed = await pluginMod.flushPendingProposals({ stateDir, auth, now: () => clockMs, callTool });
        assert.deepEqual([flushed.remainingCount, rlCtx.bg!.ledger.list(rlCtx.ownerDid).length], [0, 40]);
      } finally {
        rlCtx.close();
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Real HTTP /mcp integration: briand-hooks CLI is off by default and detached SessionEnd stages proposal and drains state', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'briand-hook-http-'));
  const owner = 'did:example:hooks-http-owner';
  const ctx = await createInMemoryMcpTestContext({
    ownerDid: owner,
    clientId: 'briand-hooks-cli',
    displayName: 'Briand Hooks CLI',
    grantedScopes: ['memory:read', 'memory:propose'],
    background: 'stub',
  });
  let baseUrl = '';
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const result = await executeMcpJsonRpcBody({
      mcpServer: ctx.mcp,
      body,
      baseUrl,
      grantedScopes: ['memory:read', 'memory:propose'],
      connectorEntry: ctx.entry,
    });
    res.writeHead(result.status, { 'Content-Type': 'application/json', ...(result.headers ?? {}) });
    res.end(result.body ? JSON.stringify(result.body) : '');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const cliStateDir = join(tmpDir, 'cli-state');
    const binPath = join(REPO_ROOT, 'plugins/claude-code/bin/briand-hooks.mjs');
    const runCli = (cmd: string) => execFileAsync(process.execPath, [binPath, cmd, '--state-dir', cliStateDir]);

    const st = JSON.parse((await runCli('status')).stdout) as Record<string, unknown>;
    assert.deepEqual([st.enabled, st.authenticated], [false, false]);
    assert.ok(typeof st.nextStep === 'string' && st.nextStep.length > 0);
    await assert.rejects(
      () => runCli('unknown-cmd'),
      (e: { code?: number; stderr?: string }) => e.code !== 0 && Boolean(e.stderr?.includes('Usage:')),
    );

    await runCli('enable');
    writeFileSync(
      join(cliStateDir, 'auth.json'),
      JSON.stringify({
        mcpUrl: `${baseUrl}/mcp`,
        clientId: ctx.entry.clientId,
        accessToken: 'test-hook-token',
        ownerDid: owner,
        connectorEntryId: ctx.entry.entryId,
        grantGeneration: ctx.entry.grantGeneration,
      }),
      { mode: 0o600 },
    );

    const endTranscript = join(tmpDir, 'session-end.jsonl');
    writeUserTranscript(endTranscript, ['Remember that my primary timezone is America/Los_Angeles.']);
    const t0 = Date.now();
    const child = execFile(process.execPath, [PLUGIN_HOOKS_PATH, 'hook', 'SessionEnd', '--state-dir', cliStateDir]);
    child.stdin?.end(
      JSON.stringify({
        hook_event_name: 'SessionEnd',
        session_id: 'cli-e2e-sess-1',
        cwd: tmpDir,
        transcript_path: endTranscript,
      }),
    );
    await new Promise<void>((res, rej) => {
      child.on('exit', code => (code === 0 ? res() : rej(new Error(`exit ${code}`))));
      child.on('error', rej);
    });
    assert.ok(Date.now() - t0 < 1500, 'SessionEnd parent exits quickly after detaching worker');

    await until(
      () => ctx.bg!.ledger.list(owner, { kind: 'memory.propose' }).some(j => j.kind === 'memory.propose'),
      () => 'detached SessionEnd worker stages memory.propose job',
      8_000,
    );
    await until(
      () => {
        const sessionsFile = join(cliStateDir, 'hook-sessions.json');
        if (!existsSync(sessionsFile) || existsSync(join(cliStateDir, 'sessions.lock'))) return false;
        try {
          const entries = Object.values(
            JSON.parse(readFileSync(sessionsFile, 'utf8')) as Record<string, { pendingProposals?: unknown[] }>,
          );
          return entries.length > 0 && entries.every(e => !e.pendingProposals?.length);
        } catch {
          return false;
        }
      },
      () => 'detached SessionEnd worker drains hook-sessions.json and releases sessions.lock',
      8_000,
    );

    await runCli('disable');
    await runCli('logout');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    ctx.close();
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
